import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { sampleBusiness } from '../checks/paper-fixture.ts';
import { paperLayouts } from '../src/documents/paper-layouts.ts';
import * as backup from './backup.ts';
import { billingStoreFor } from './billing-store.ts';
import { createJobStore } from './job-store.ts';
import { runOperation, type OperationAnswer } from './operations.ts';
import { catchUpInvoicePapers } from './paper-operations.ts';
import * as paperScratch from './paper-scratch.ts';
import { recoverPaperScratch } from './paper-scratch.ts';
import { paperStore } from './paper-store.ts';
import { renameStoreFile } from './rename-store-file.ts';

// A deterministic invoice or proposal stage `paper/.staging-<kind>-<sha256>/` is made inside a Billing or Draws write
// before it commits. Its keep writes the stage record `paper/.staging-stage+<uuid>` before the rename, so the stage is
// owned from the moment it exists. The listener's passes reclaim an owned, whole, unchanged stage that no committed
// reference names by moving it to `paper/.staging-reclaim-<uuid>` in one rename and then removing its files. Every
// name and byte here is synthetic.

const actor = { kind: 'agent', label: 'Synthetic paper stage custody' } as const;
const info = { fileName: 'synthetic.pdf', layout: paperLayouts.letterheadCheck, madeAt: '2041-04-07T12:00:00.000Z' };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const stageRecordPattern = /^\.staging-stage\+([0-9a-f-]{36})$/;
const reclaimPattern = /^\.staging-reclaim-[0-9a-f-]{36}$/;
const scratchPattern = /^\.staging-[0-9a-f]{64}-[0-9a-f-]{36}$/;

/** The listener's pass, as `listen.ts` runs it. Before stage ownership there was no such pass, and nothing was reclaimed. */
const recover = (directory: string): { removed: number; kept: number } =>
  paperScratch.recoverPaperStages?.(directory, () => backup.committedPaperDigests(directory)) ?? { removed: 0, kept: 0 };

const listed = (paper: string, pattern: RegExp) => (existsSync(paper) ? readdirSync(paper).filter((name) => pattern.test(name)).sort() : []);
const stageRecords = (paper: string) => listed(paper, stageRecordPattern);
const reclaims = (paper: string) => listed(paper, reclaimPattern);
const readRecord = (paper: string, name: string) => JSON.parse(readFileSync(join(paper, name), 'utf8')) as {
  schema: string; uuid: string; kind: string; sha256: string; directory: string; folder: { dev: string; ino: string };
  files: Record<'file.pdf' | 'file.json', { dev: string; ino: string; byteLength: number; sha256: string }>;
};
const identity = (path: string) => {
  const stat = lstatSync(path, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
};

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message}`);
  return answer.result as T;
}

function mockFs<K extends 'renameSync' | 'unlinkSync' | 'rmdirSync'>(t: TestContext, name: K, wrap: (real: typeof fs[K]) => typeof fs[K]) {
  const real = fs[name];
  const stub = t.mock.method(fs, name, wrap(real.bind(fs) as typeof fs[K]) as never);
  syncBuiltinESMExports();
  const restore = () => {
    stub.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

function tempData(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'projects-paper-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'data');
  mkdirSync(directory);
  return { root, directory, paper: join(directory, 'paper') };
}

/** A synthetic draft standalone invoice, ready to issue at revision 3, in `directory`. */
function draftInvoice(directory: string, clock: { now: () => string; issueDate: string } = { now: () => '2041-04-07T12:00:00.000Z', issueDate: '2041-04-07' }) {
  const invoiceId = 'stage-inv';
  const store = createJobStore(directory);
  const billing = billingStoreFor(store);
  const call = (name: string, input: Record<string, unknown>) => runOperation(store, name, input, actor, clock.now);
  ok(call('billing.update_settings', { baseRevision: 1, requestId: 'seller', business: sampleBusiness }));
  ok(call('billing.create_customer', { requestId: 'buyer', customerId: 'buyer', name: 'Synthetic Buyer' }));
  ok(call('billing.create_invoice', { invoiceId, requestId: 'draft', customerId: 'buyer' }));
  ok(call('billing.put_invoice_line', { invoiceId, baseRevision: 1, requestId: 'line', line: { lineId: 'a', description: 'Synthetic panel', amountCents: 12_345 } }));
  ok(call('billing.update_invoice', { invoiceId, baseRevision: 2, requestId: 'rate', changes: { taxRateBps: 0 } }));
  const ledger = join(directory, 'billing.json');
  return {
    store, billing, call, invoiceId, ledger,
    issue: { invoiceId, baseRevision: 3, requestId: 'issue', issueDate: clock.issueDate },
    ledgerBytes: () => readFileSync(ledger),
    invoice: () => billing.read().invoices[invoiceId]!,
  };
}

/** Every final replacement of billing.json fails with EPERM, as when another program holds the ledger through the shared retry. */
function holdLedger(t: TestContext, ledger: string) {
  return mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === ledger) throw Object.assign(new Error('EPERM: synthetic hold on the ledger'), { code: 'EPERM', syscall: 'rename' });
    return real(from, to);
  }) as typeof fs.renameSync);
}

/** `billing.issue_invoice` refused by a held ledger: its stage is made, owned and never committed. */
function abandonedIssue(t: TestContext, directory: string, paper: string, clock?: Parameters<typeof draftInvoice>[1]) {
  const env = draftInvoice(directory, clock);
  const ledgerBefore = env.ledgerBytes();
  const release = holdLedger(t, env.ledger);
  const answer = env.call('billing.issue_invoice', env.issue);
  release();
  assert.equal(answer.ok, false);
  assert.equal((answer as Extract<OperationAnswer, { ok: false }>).error.code, 'billing_save_busy');
  assert.deepEqual(env.ledgerBytes(), ledgerBefore, 'nothing was committed');
  const [stage] = listed(paper, /^\.staging-invoice-[0-9a-f]{64}$/);
  assert.ok(stage, 'the refused issue left its deterministic stage');
  const [record] = stageRecords(paper);
  assert.ok(record, 'and the stage record that owns it');
  const stagePath = join(paper, stage);
  return { ...env, ledgerBefore, stage, stagePath, record, sha256: stage.slice('.staging-invoice-'.length), pdf: readFileSync(join(stagePath, 'file.pdf')), json: readFileSync(join(stagePath, 'file.json')) };
}

/** The issue's one commit: a fresh number, the kept PDF published canonically, the flag cleared, one history entry. */
function assertIssuedOnce(env: ReturnType<typeof draftInvoice>, directory: string, expected: { sha256: string; pdf: Buffer; json?: Buffer }) {
  const invoice = env.invoice();
  assert.equal(invoice.status, 'issued');
  assert.equal(invoice.number, 'INV-0001');
  assert.equal(invoice.issue?.paper?.sha256, expected.sha256);
  assert.equal(invoice.issue?.paperStaged, undefined);
  assert.deepEqual(readFileSync(join(directory, 'paper', expected.sha256, 'file.pdf')), expected.pdf);
  if (expected.json) assert.deepEqual(readFileSync(join(directory, 'paper', expected.sha256, 'file.json')), expected.json);
  assert.equal(env.billing.read().history.filter((entry) => entry.requestId === 'issue').length, 1);
  assert.equal(env.billing.read().settings.nextNumber, 2);
}

test('a new invoice or proposal stage is owned from creation: its record names the kind, digest, stage, and the identities the rename kept', (t) => {
  const { directory, paper } = tempData(t);
  const store = paperStore(directory);
  for (const kind of ['invoice', 'proposal'] as const) {
    const bytes = Buffer.from(`%PDF-1.4 synthetic ${kind} stage\n`);
    const kept = store.keep(bytes, info, kind);
    const stage = join(paper, `.staging-${kind}-${kept.sha256}`);
    const name = stageRecords(paper).find((record) => readRecord(paper, record).kind === kind);
    assert.ok(name, `${kind}: owned`);
    const record = readRecord(paper, name);
    assert.equal(record.schema, 'paper-stage/v1');
    assert.equal(record.uuid, stageRecordPattern.exec(name)![1]);
    assert.equal(record.sha256, sha(bytes));
    assert.equal(record.directory, `.staging-${kind}-${sha(bytes)}`);
    // The identities taken in the scratch folder are the stage's own after the real rename on this file system.
    assert.deepEqual(record.folder, identity(stage));
    for (const child of ['file.pdf', 'file.json'] as const) {
      const bytesOnDisk = readFileSync(join(stage, child));
      assert.deepEqual({ dev: record.files[child].dev, ino: record.files[child].ino }, identity(join(stage, child)), `${kind} ${child}`);
      assert.equal(record.files[child].byteLength, bytesOnDisk.length);
      assert.equal(record.files[child].sha256, sha(bytesOnDisk));
    }
  }
  assert.deepEqual(listed(paper, /^\.staging-scratch\+/), [], 'the scratch records are retired as before');
  assert.deepEqual(listed(paper, scratchPattern), []);
  // A canonical keep is published under its digest and owns no stage.
  store.keep(Buffer.from('%PDF-1.4 synthetic canonical\n'), info);
  assert.equal(stageRecords(paper).length, 2);
});

test('an issue refused by a held ledger leaves an owned stage that the pass reclaims, and the same request then issues once with the same PDF', (t) => {
  const { directory, paper } = tempData(t);
  const left = abandonedIssue(t, directory, paper);
  const before = readdirSync(paper).filter((name) => name !== left.stage && name !== left.record).sort();

  assert.deepEqual(recover(directory), { removed: 1, kept: 0 });
  assert.equal(existsSync(left.stagePath), false, 'the abandoned stage is gone');
  assert.deepEqual(stageRecords(paper), [], 'with its record');
  assert.deepEqual(reclaims(paper), []);
  assert.deepEqual(readdirSync(paper).sort(), before, 'nothing else in the paper folder changed');
  assert.deepEqual(left.ledgerBytes(), left.ledgerBefore, 'the ledger is untouched');

  ok(left.call('billing.issue_invoice', left.issue));
  assertIssuedOnce(left, directory, left);
  const replay = ok<{ replayed?: boolean; revision: number }>(left.call('billing.issue_invoice', left.issue));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 4);
  // The retry's own stage was published by its committed reference, which retired its record; the pass has nothing to do.
  assert.deepEqual(stageRecords(paper), []);
  assert.deepEqual(recover(directory), { removed: 0, kept: 0 });
  assert.ok(existsSync(join(paper, left.sha256, 'file.pdf')));
});

test('an exact retry before any pass reuses the owned stage and commits it once; the output equals the retry after a pass', (t) => {
  const first = tempData(t);
  const left = abandonedIssue(t, first.directory, first.paper);
  const owned = readRecord(first.paper, left.record);
  ok(left.call('billing.issue_invoice', left.issue));
  assertIssuedOnce(left, first.directory, left);
  // The committed reference published the reused stage itself: the same folder is now the canonical paper.
  assert.deepEqual(identity(join(first.paper, left.sha256)), owned.folder);
  assert.deepEqual(stageRecords(first.paper), [], 'publication retired the record of the folder it moved');
  assert.deepEqual(recover(first.directory), { removed: 0, kept: 0 });
  assert.ok(existsSync(join(first.paper, left.sha256, 'file.pdf')));

  const second = tempData(t);
  const again = abandonedIssue(t, second.directory, second.paper);
  assert.deepEqual(recover(second.directory), { removed: 1, kept: 0 });
  ok(again.call('billing.issue_invoice', again.issue));
  assertIssuedOnce(again, second.directory, again);
  assert.equal(again.sha256, left.sha256);
  assert.deepEqual(readFileSync(join(second.paper, again.sha256, 'file.pdf')), readFileSync(join(first.paper, left.sha256, 'file.pdf')));
  assert.deepEqual(again.ledgerBytes(), left.ledgerBytes(), 'the same committed ledger either way');
});

test('every committed reference keeps its owned stage: Billing issue and void, a Draw prepared invoice, an accepted proposal, and an unflagged duplicate', (t) => {
  const { directory, paper } = tempData(t);
  const store = paperStore(directory);
  const kept = (label: string, kind: 'invoice' | 'proposal' = 'invoice') => store.keep(Buffer.from(`%PDF-1.4 synthetic ${label}\n`), info, kind);
  const issue = kept('issue');
  const voided = kept('void');
  const prepared = kept('prepared draw invoice');
  const proposal = kept('accepted proposal', 'proposal');
  const duplicate = kept('duplicate');
  store.keep(Buffer.from('%PDF-1.4 synthetic duplicate\n'), info);
  const abandoned = kept('abandoned');
  const reference = (paperRef: { sha256: string }) => ({ sha256: paperRef.sha256, previewSha256: 'e'.repeat(64) });
  writeFileSync(join(directory, 'billing.json'), JSON.stringify({
    invoices: {
      a: { invoiceId: 'a', number: 'INV-0001', status: 'void', issue: { paper: reference(issue), paperStaged: true, invoiceLayout: 1 }, void: { paper: reference(voided), paperStaged: true } },
      b: { invoiceId: 'b', number: 'INV-0002', status: 'issued', issue: { paper: reference(duplicate), invoiceLayout: 1 } },
    },
  }));
  writeFileSync(join(directory, 'draws.json'), JSON.stringify({
    jobs: {
      'SYN-JOB-1': {
        book: {
          acceptedPackets: [{ estimateRevision: 1, proposalPaper: reference(proposal), proposalPaperStaged: true, proposalLayout: 1 }],
          draws: [{ drawId: 'd1', status: 'issued', issue: { drawNumber: 1, invoiceId: 'draw-invoice', preparedInvoice: { invoicePaper: reference(prepared), invoiceLayout: 1 } } }],
        },
      },
    },
  }));
  const ownedBefore = stageRecords(paper);
  assert.equal(ownedBefore.length, 6);

  assert.deepEqual(recover(directory), { removed: 1, kept: 5 });
  for (const [label, paperRef, kind] of [['issue', issue, 'invoice'], ['void', voided, 'invoice'], ['prepared', prepared, 'invoice'], ['proposal', proposal, 'proposal'], ['duplicate', duplicate, 'invoice']] as const) {
    assert.deepEqual(readdirSync(join(paper, `.staging-${kind}-${paperRef.sha256}`)).sort(), ['file.json', 'file.pdf'], `${label} stays whole`);
  }
  assert.equal(existsSync(join(paper, `.staging-invoice-${abandoned.sha256}`)), false, 'only the unreferenced stage went');
  assert.ok(existsSync(join(paper, duplicate.sha256, 'file.pdf')), 'the canonical copy of the duplicate stays');
  assert.equal(stageRecords(paper).length, 5);
});

test('references that cannot be read or validated keep every stage, as do stages with no record', (t) => {
  const cases: Array<[string, (directory: string) => void]> = [
    ['Billing ledger is not JSON', (directory) => writeFileSync(join(directory, 'billing.json'), '{"invoices":')],
    ['Draws record is an array', (directory) => writeFileSync(join(directory, 'draws.json'), '[]')],
    ['Billing ledger is a folder', (directory) => mkdirSync(join(directory, 'billing.json'))],
    ['an issued invoice promises a kept layout with no reference', (directory) => writeFileSync(join(directory, 'billing.json'), JSON.stringify({ invoices: { a: { invoiceId: 'a', number: 'INV-0001', issue: { invoiceLayout: 1 } } } }))],
    ['a reference names no whole digest', (directory) => writeFileSync(join(directory, 'billing.json'), JSON.stringify({ invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: 'abc' }, paperStaged: true } } } }))],
  ];
  for (const [name, damage] of cases) {
    const { directory, paper } = tempData(t);
    paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic abandoned\n'), info, 'invoice');
    damage(directory);
    const before = readdirSync(paper).sort();
    assert.deepEqual(recover(directory), { removed: 0, kept: 1 }, name);
    assert.deepEqual(readdirSync(paper).sort(), before, `${name}: everything stays`);
  }

  // A stage from an earlier version, with no record, is never reclaimed even when nothing references it.
  const { directory, paper } = tempData(t);
  const bytes = Buffer.from('%PDF-1.4 synthetic legacy stage\n');
  const legacy = join(paper, `.staging-proposal-${sha(bytes)}`);
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'file.pdf'), bytes);
  writeFileSync(join(legacy, 'file.json'), '{}\n');
  assert.deepEqual(recover(directory), { removed: 0, kept: 0 });
  assert.deepEqual(readdirSync(legacy).sort(), ['file.json', 'file.pdf']);
});

test('a changed, incomplete, extended, replaced or linked stage and a damaged record are never reclaimed', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'projects-paper-stage-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  type Left = { directory: string; paper: string; stage: string; record: string; bytes: Buffer };
  const cases: Array<[string, (left: Left) => void, { recordStays: boolean }]> = [
    ['changed PDF byte', (left) => writeFileSync(join(left.stage, 'file.pdf'), Buffer.alloc(left.bytes.length, 0x41)), { recordStays: true }],
    ['PDF replaced by an identical file', (left) => {
      writeFileSync(join(left.stage, 'replacement'), left.bytes);
      renameSync(join(left.stage, 'replacement'), join(left.stage, 'file.pdf'));
    }, { recordStays: true }],
    ['unexpected child', (left) => writeFileSync(join(left.stage, 'notes.txt'), 'unrelated'), { recordStays: true }],
    ['metadata missing', (left) => fs.unlinkSync(join(left.stage, 'file.json')), { recordStays: true }],
    ['damaged record', (left) => writeFileSync(left.record, 'not json'), { recordStays: true }],
    ['record for the other kind', (left) => writeFileSync(left.record, readFileSync(left.record, 'utf8').replace('"kind":"invoice"', '"kind":"proposal"')), { recordStays: true }],
    ['record naming another stage', (left) => writeFileSync(left.record, readFileSync(left.record, 'utf8').replace(/"directory":"[^"]+"/, `"directory":".staging-invoice-${'0'.repeat(64)}"`)), { recordStays: true }],
    ['oversize record', (left) => writeFileSync(left.record, readFileSync(left.record, 'utf8').replace('}', `,"pad":"${'x'.repeat(5000)}"}`)), { recordStays: true }],
    // Not this record's folder any more: the record retires, and the folder at the stage name stays.
    ['stage replaced by another folder with the same files', (left) => {
      // Setup moves use the shared bounded retry: a scanner can briefly hold a folder just written under the temp folder.
      renameStoreFile(left.stage, `${left.stage}-moved`);
      mkdirSync(left.stage);
      for (const child of ['file.pdf', 'file.json']) writeFileSync(join(left.stage, child), readFileSync(join(`${left.stage}-moved`, child)));
    }, { recordStays: false }],
    ['stage replaced by a junction to the same files', (left) => {
      const target = join(outside, basename(left.directory));
      renameStoreFile(left.stage, target);
      symlinkSync(target, left.stage, 'junction');
    }, { recordStays: false }],
  ];
  for (const [name, change, expected] of cases) {
    const { directory, paper } = tempData(t);
    const bytes = Buffer.from(`%PDF-1.4 synthetic ${name}\n`);
    const kept = paperStore(directory).keep(bytes, info, 'invoice');
    const [record] = stageRecords(paper);
    const left = { directory, paper, stage: join(paper, `.staging-invoice-${kept.sha256}`), record: join(paper, record!), bytes };
    change(left);
    const files = readdirSync(left.stage).sort();
    const result = recover(directory);
    assert.equal(result.removed, expected.recordStays ? 0 : 1, name);
    assert.ok(existsSync(left.stage), `${name}: the stage name keeps what is there`);
    assert.deepEqual(readdirSync(left.stage).sort(), files, `${name}: every file stays`);
    assert.equal(existsSync(left.record), expected.recordStays, `${name}: record`);
    assert.deepEqual(reclaims(paper), [], `${name}: nothing moved`);
  }

  // The paper folder is a junction: nothing inside it is read.
  const { directory, paper } = tempData(t);
  paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic behind a junction\n'), info, 'invoice');
  renameStoreFile(paper, join(outside, 'paper'));
  symlinkSync(join(outside, 'paper'), paper, 'junction');
  assert.deepEqual(recover(directory), { removed: 0, kept: 0 });
  assert.equal(stageRecords(join(outside, 'paper')).length, 1);
});

test('a held stage stays whole through a restart, and an interrupted removal leaves the stage name free for the same request, whose reference then keeps the rest', (t) => {
  const { directory, paper } = tempData(t);
  const left = abandonedIssue(t, directory, paper);

  // Windows refuses to rename a folder while a file inside it is held: the stage stays whole at its name.
  let held = true;
  mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (held && String(from) === left.stagePath) throw Object.assign(new Error('EPERM: synthetic hold on a stage file'), { code: 'EPERM' });
    return real(from, to);
  }) as typeof fs.renameSync);
  assert.deepEqual(recover(directory), { removed: 0, kept: 1 });
  assert.deepEqual(recover(directory), { removed: 0, kept: 1 }, 'a restart while still held keeps it too');
  assert.deepEqual(readFileSync(join(left.stagePath, 'file.pdf')), left.pdf);
  held = false;

  // The stage moves out of its name in one rename; the first file is removed, and removing the second is held.
  const removed = interruptSecondRemoval(t);
  assert.deepEqual(recover(directory), { removed: 0, kept: 1 });
  assert.equal(existsSync(left.stagePath), false, 'no partial stage is left at the deterministic name');
  const moved = assertGenuinelyPartial(paper, removed);
  assert.deepEqual(stageRecords(paper), [left.record], 'the record still owns the moved folder');

  // The same request finishes now, from a fresh stage with the same bytes.
  ok(left.call('billing.issue_invoice', left.issue));
  assertIssuedOnce(left, directory, left);
  assert.deepEqual(stageRecords(paper), [left.record], 'the retry stage record retired at publication');

  // The committed issue now names the same digest, so no later pass removes what is left of the moved folder.
  removed.release();
  const recordBytes = readFileSync(join(paper, left.record));
  for (let pass = 0; pass < 2; pass += 1) assert.deepEqual(recover(directory), { removed: 0, kept: 1 });
  assert.deepEqual(readdirSync(moved.path), [moved.left]);
  assert.deepEqual(readFileSync(join(moved.path, moved.left)), moved.bytes);
  assert.deepEqual(readFileSync(join(paper, left.record)), recordBytes);
  assert.deepEqual(readFileSync(join(paper, left.sha256, 'file.pdf')), left.pdf);
});

/** Let the first unlink inside a moved stage through and refuse the next, as a hold that starts mid-removal does. */
function interruptSecondRemoval(t: TestContext) {
  const state = { first: undefined as string | undefined, release: () => {} };
  state.release = mockFs(t, 'unlinkSync', (real) => ((path: fs.PathLike) => {
    if (reclaimPattern.test(basename(join(String(path), '..')))) {
      if (state.first !== undefined) throw Object.assign(new Error('EBUSY: synthetic hold during removal'), { code: 'EBUSY' });
      state.first = basename(String(path));
    }
    return real(path);
  }) as typeof fs.unlinkSync);
  return state;
}

/** Exactly one recorded file is gone from the moved folder and the other is still there, byte for byte. */
function assertGenuinelyPartial(paper: string, removed: { first: string | undefined }) {
  const [reclaim] = reclaims(paper);
  assert.ok(reclaim, 'the stage was moved aside');
  const path = join(paper, reclaim);
  assert.ok(removed.first === 'file.pdf' || removed.first === 'file.json', 'one recorded file was removed');
  const left = removed.first === 'file.pdf' ? 'file.json' : 'file.pdf';
  assert.deepEqual(readdirSync(path), [left], 'only the other file is left');
  return { path, left, bytes: readFileSync(join(path, left)) };
}

test('a malformed container or reference that could carry a paper keeps every stage; legacy shapes still allow cleanup', (t) => {
  const reference = (sha256: string) => ({ sha256, previewSha256: 'e'.repeat(64) });
  const issuedDraw = (paperRef: unknown) => ({ drawId: 'd1', status: 'issued', issue: { drawNumber: 1, invoiceId: 'draw-invoice', preparedInvoice: { invoicePaper: paperRef, invoiceLayout: 1 } } });
  // A paper other than the stage, so only the inventory's validation can keep the stage.
  const elsewhere = 'd'.repeat(64);
  const cases: Array<[string, 'invoice' | 'proposal', (sha256: string) => { billing?: unknown; draws?: unknown }]> = [
    ['acceptedPackets stored as an object', 'proposal', (sha256) => ({ draws: { jobs: { J: { book: { acceptedPackets: { 0: { estimateRevision: 1, proposalPaper: reference(sha256), proposalPaperStaged: true, proposalLayout: 1 } }, draws: [] } } } } })],
    ['draws stored as a string', 'invoice', () => ({ draws: { jobs: { J: { book: { acceptedPackets: [], draws: 'd1' } } } } })],
    ['a job entry that is null', 'invoice', () => ({ draws: { jobs: { J: null } } })],
    ['a job with no book', 'invoice', () => ({ draws: { jobs: { J: { revision: 1 } } } })],
    ['a Draw issue that is a number', 'invoice', () => ({ draws: { jobs: { J: { book: { draws: [{ drawId: 'd1', status: 'issued', issue: 7 }] } } } } })],
    ['a prepared invoice that is an array', 'invoice', () => ({ draws: { jobs: { J: { book: { draws: [{ drawId: 'd1', status: 'issued', issue: { preparedInvoice: [] } }] } } } } })],
    ['invoices stored as an array', 'invoice', () => ({ billing: { invoices: [] } })],
    ['an invoice void that is a string', 'invoice', () => ({ billing: { invoices: { a: { invoiceId: 'a', status: 'void', issue: {}, void: 'yes' } } } })],
    ['a reference to another paper with no preview digest', 'invoice', () => ({ billing: { invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: elsewhere }, paperStaged: true, invoiceLayout: 1 } } } } })],
    ['a reference to another paper with a short preview digest', 'invoice', () => ({ billing: { invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: elsewhere, previewSha256: 'abc' }, paperStaged: true } } } } })],
    ['a Draw reference to another paper with no preview digest', 'invoice', () => ({ draws: { jobs: { J: { book: { draws: [issuedDraw({ sha256: elsewhere })] } } } } })],
    ['an accepted proposal reference to another paper with an upper-case preview digest', 'proposal', () => ({ draws: { jobs: { J: { book: { acceptedPackets: [{ estimateRevision: 1, proposalPaper: { sha256: elsewhere, previewSha256: 'E'.repeat(64) }, proposalLayout: 1 }], draws: [] } } } } })],
    ['a reference with an upper-case PDF digest', 'invoice', (sha256) => ({ billing: { invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: sha256.toUpperCase(), previewSha256: 'e'.repeat(64) }, invoiceLayout: 1 } } } } })],
    ['a reference that is a string', 'invoice', (sha256) => ({ billing: { invoices: { a: { invoiceId: 'a', issue: { paper: sha256, invoiceLayout: 1 } } } } })],
    ['a prepared Draw invoice not marked issued', 'invoice', (sha256) => ({ draws: { jobs: { J: { book: { draws: [{ ...issuedDraw(reference(sha256)), status: 'reopened' }] } } } } })],
  ];
  // Every case runs before the assertion, so a failure names each case that would remove its stage.
  const outcomes: Record<string, unknown> = {};
  for (const [name, kind, ledgers] of cases) {
    const { directory, paper } = tempData(t);
    const kept = paperStore(directory).keep(Buffer.from(`%PDF-1.4 synthetic ${name}\n`), info, kind);
    const written = ledgers(kept.sha256);
    if (written.billing !== undefined) writeFileSync(join(directory, 'billing.json'), JSON.stringify(written.billing));
    if (written.draws !== undefined) writeFileSync(join(directory, 'draws.json'), JSON.stringify(written.draws));
    const before = readdirSync(paper).sort();
    const result = recover(directory);
    const stage = join(paper, `.staging-${kind}-${kept.sha256}`);
    outcomes[name] = {
      result,
      stageAndRecordStay: readdirSync(paper).sort().join() === before.join(),
      stageWhole: existsSync(stage) && readdirSync(stage).sort().join() === 'file.json,file.pdf',
    };
  }
  const kept = { result: { removed: 0, kept: 1 }, stageAndRecordStay: true, stageWhole: true };
  assert.deepEqual(outcomes, Object.fromEntries(cases.map(([name]) => [name, kept])));

  // Valid records from earlier versions and legitimately absent or null optional fields are a complete inventory.
  const { directory, paper } = tempData(t);
  const abandoned = paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic abandoned beside legacy records\n'), info, 'invoice');
  const other = 'c'.repeat(64);
  writeFileSync(join(directory, 'billing.json'), JSON.stringify({
    settings: { nextNumber: 3 },
    invoices: {
      draft: { invoiceId: 'draft', status: 'draft', draft: { lines: [] }, void: null },
      before: { invoiceId: 'before', number: 'INV-0001', status: 'issued', issue: { issuedAt: '2026-01-01T00:00:00Z' }, void: null },
      kept: { invoiceId: 'kept', number: 'INV-0002', status: 'void', issue: { paper: reference(other), invoiceLayout: 1 }, void: { paper: reference(other) } },
    },
  }));
  writeFileSync(join(directory, 'draws.json'), JSON.stringify({
    jobs: {
      old: { revision: 2, book: { draws: [{ drawId: 'd0', status: 'draft' }, { drawId: 'd1', status: 'issued', issue: null }] } },
      accepted: { revision: 3, book: { acceptedPackets: [{ estimateRevision: 1, packet: {} }, { estimateRevision: 2, proposalPaper: reference(other), proposalLayout: 1 }], draws: [issuedDraw(reference(other))] } },
    },
  }));
  assert.deepEqual(recover(directory), { removed: 1, kept: 0 });
  assert.equal(existsSync(join(paper, `.staging-invoice-${abandoned.sha256}`)), false);
  assert.deepEqual(stageRecords(paper), []);
});

test('backup reads past a malformed Draw container, a missing draws list or an unresolved staged marker as before, while removal keeps the stage', (t) => {
  const records: Array<[string, { billing?: unknown; draws: (sha256: string) => unknown }]> = [
    ['acceptedPackets stored as an object', { draws: (sha256) => ({ jobs: { J: { revision: 1, book: { acceptedPackets: { 0: { estimateRevision: 1, proposalPaper: { sha256, previewSha256: 'e'.repeat(64) } } }, draws: [] } } } }) }],
    ['a Draw book with no draws list', { draws: () => ({ jobs: { J: { revision: 1, book: { acceptedPackets: [] } } } }) }],
    ['an accepted proposal staged marker without its reference', { draws: () => ({ jobs: { J: { revision: 1, book: { acceptedPackets: [{ estimateRevision: 1, proposalPaperStaged: true }], draws: [] } } } }) }],
    ['a Billing issue staged marker without its reference', {
      billing: { invoices: { a: { invoiceId: 'a', number: 'INV-0001', status: 'issued', issue: { issuedAt: '2041-04-07T12:00:00.000Z', paperStaged: true }, void: null } } },
      draws: () => ({ jobs: { J: { revision: 1, book: { draws: [] } } } }),
    }],
  ];
  for (const [name, written] of records) {
    const { directory, paper } = tempData(t);
    const kept = paperStore(directory).keep(Buffer.from(`%PDF-1.4 synthetic behind ${name}\n`), info, 'proposal');
    if (written.billing !== undefined) writeFileSync(join(directory, 'billing.json'), JSON.stringify(written.billing));
    writeFileSync(join(directory, 'draws.json'), JSON.stringify(written.draws(kept.sha256)));
    const manifest = backup.backupManifest(directory, '2041-04-07T12:00:00.000Z');
    assert.equal(manifest.counts.drawBooks, 1, name);
    assert.ok(manifest.leftOut.includes(`paper/.staging-proposal-${kept.sha256}`), `${name}: the stage stays outside the backup`);
    assert.equal(backup.committedPaperDigests(directory), undefined, `${name}: the removal inventory refuses the same record`);
    assert.deepEqual(recover(directory), { removed: 0, kept: 1 }, name);
    assert.deepEqual(readdirSync(join(paper, `.staging-proposal-${kept.sha256}`)).sort(), ['file.json', 'file.pdf'], name);
  }
});

/** One data folder holding a genuinely partial moved stage (left by an interrupted pass) and a whole owned stage. */
function partialAndWhole(t: TestContext, name: string, kind: 'invoice' | 'proposal') {
  const { directory, paper } = tempData(t);
  paperStore(directory).keep(Buffer.from(`%PDF-1.4 synthetic partly removed beside ${name}\n`), info, 'invoice');
  const removal = interruptSecondRemoval(t);
  assert.deepEqual(recover(directory), { removed: 0, kept: 1 }, `${name}: the interrupted pass`);
  removal.release();
  const moved = assertGenuinelyPartial(paper, removal);
  const whole = paperStore(directory).keep(Buffer.from(`%PDF-1.4 synthetic ${name}\n`), info, kind);
  const stage = join(paper, `.staging-${kind}-${whole.sha256}`);
  assert.equal(stageRecords(paper).length, 2);
  return { directory, paper, moved, sha256: whole.sha256, stage };
}

/** Every record, stage and remaining file in the paper folder, by name and bytes. */
function paperContents(paper: string) {
  const entries: Record<string, string> = {};
  for (const name of readdirSync(paper).sort()) {
    const path = join(paper, name);
    if (lstatSync(path).isDirectory()) {
      for (const child of readdirSync(path).sort()) entries[`${name}/${child}`] = sha(readFileSync(join(path, child)));
    } else {
      entries[name] = sha(readFileSync(path));
    }
  }
  return entries;
}

test('a missing required container, an unresolved staged marker, or a kept contract without its accepted proposal keeps every stage, remaining file and record', (t) => {
  const reference = (sha256: string, previewSha256 = 'e'.repeat(64)) => ({ sha256, previewSha256 });
  // Papers other than the whole stage, so only the strict read can keep it.
  const elsewhere = 'd'.repeat(64);
  const contract = 'c'.repeat(64);
  const book = (fields: Record<string, unknown>) => ({ draws: { jobs: { J: { revision: 1, book: fields } } } });
  const accepted = (fields: Record<string, unknown>) => book({ acceptedPackets: [{ estimateRevision: 1, acceptedAt: '2041-04-07T12:00:00.000Z', packet: { digest: 'p'.repeat(8) }, ...fields }], draws: [] });
  const invoice = (fields: Record<string, unknown>) => ({ billing: { invoices: { a: { invoiceId: 'a', number: 'INV-0001', status: 'issued', void: null, ...fields } } } });
  const cases: Array<[string, 'invoice' | 'proposal', (sha256: string) => { billing?: unknown; draws?: unknown }]> = [
    // Required containers: the stores refuse these records as damaged (billing-store load, draws-store load, DrawBook).
    ['billing.json with no invoices table', 'invoice', () => ({ billing: { schema: 'billing-store/v1' } })],
    ['billing.json with a null invoices table', 'invoice', () => ({ billing: { invoices: null } })],
    ['draws.json with no jobs table', 'invoice', () => ({ draws: { schema: 'draws-store/v1' } })],
    ['draws.json with a null jobs table', 'invoice', () => ({ draws: { jobs: null } })],
    ['a Draw book with no draws list', 'invoice', () => book({ acceptedPackets: [] })],
    ['a Draw book with a null draws list', 'invoice', () => book({ draws: null })],
    // Staged markers and layouts without their reference, and references without their layout.
    ['a Billing issue staged marker without its reference or layout', 'invoice', () => invoice({ issue: { issuedAt: '2041-04-07T12:00:00.000Z', paperStaged: true } })],
    ['a Billing void staged marker without its reference', 'invoice', () => invoice({ status: 'void', issue: { issuedAt: '2041-04-07T12:00:00.000Z' }, void: { reason: 'synthetic', paperStaged: true } })],
    ['a Billing issue reference to another paper without its layout', 'invoice', () => invoice({ issue: { paper: reference(elsewhere), paperStaged: true } })],
    ['a Billing issue reference to another paper with an unknown layout', 'invoice', () => invoice({ issue: { paper: reference(elsewhere), invoiceLayout: 2 } })],
    ['a Billing issue staged marker that is not true', 'invoice', () => invoice({ issue: { paper: reference(elsewhere), paperStaged: 'yes', invoiceLayout: 1 } })],
    ['an accepted proposal staged marker without its reference or layout', 'proposal', () => accepted({ proposalPaperStaged: true })],
    ['an accepted proposal reference to another paper without its layout', 'proposal', () => accepted({ proposalPaper: reference(elsewhere), proposalPaperStaged: true })],
    ['a prepared Draw invoice reference to another paper without its layout', 'invoice', () => book({ draws: [{ drawId: 'd1', status: 'issued', issue: { drawNumber: 1, preparedInvoice: { invoicePaper: reference(elsewhere) } } }] })],
    // Kept contracts: verifyKeptContractPaper reads one only beside its accepted proposal, and the proposal it names is that one.
    ['a kept contract whose accepted proposal reference and layout were lost', 'proposal', (sha256) => accepted({ contractPaper: reference(contract), contractLayout: 1, contractProposalPaper: reference(sha256) })],
    ['a kept contract naming a proposal other than the accepted one', 'proposal', (sha256) => accepted({ proposalPaper: reference(elsewhere), proposalLayout: 1, contractPaper: reference(contract), contractLayout: 1, contractProposalPaper: reference(sha256) })],
    ['a kept contract whose proposal preview differs from the accepted one', 'proposal', () => accepted({ proposalPaper: reference(elsewhere), proposalLayout: 1, contractPaper: reference(contract), contractLayout: 1, contractProposalPaper: reference(elsewhere, 'f'.repeat(64)) })],
    ['a kept contract proposal reference without its contract', 'proposal', (sha256) => accepted({ proposalPaper: reference(elsewhere), proposalLayout: 1, contractProposalPaper: reference(sha256) })],
    ['a kept contract without its layout', 'proposal', () => accepted({ proposalPaper: reference(elsewhere), proposalLayout: 1, contractPaper: reference(contract), contractProposalPaper: reference(elsewhere) })],
  ];
  // Every case runs before the assertion, so a failure names each case that would remove anything.
  const outcomes: Record<string, unknown> = {};
  for (const [name, kind, ledgers] of cases) {
    const data = partialAndWhole(t, name, kind);
    const written = ledgers(data.sha256);
    if (written.billing !== undefined) writeFileSync(join(data.directory, 'billing.json'), JSON.stringify(written.billing));
    if (written.draws !== undefined) writeFileSync(join(data.directory, 'draws.json'), JSON.stringify(written.draws));
    const before = paperContents(data.paper);
    outcomes[name] = {
      inventory: backup.committedPaperDigests(data.directory) === undefined ? 'unavailable' : 'available',
      result: recover(data.directory),
      everyStageFileAndRecordStays: JSON.stringify(paperContents(data.paper)) === JSON.stringify(before),
    };
  }
  const kept = { inventory: 'unavailable', result: { removed: 0, kept: 2 }, everyStageFileAndRecordStays: true };
  assert.deepEqual(outcomes, Object.fromEntries(cases.map(([name]) => [name, kept])));
});

test('records that do not exist yet and historically optional fields are a complete inventory, so verified removal resumes', (t) => {
  const reference = (sha256: string) => ({ sha256, previewSha256: 'e'.repeat(64) });
  const other = 'c'.repeat(64);
  const proposal = 'b'.repeat(64);
  const states: Array<[string, { billing?: unknown; draws?: unknown }]> = [
    ['neither record exists yet', {}],
    ['only Billing exists, with no invoices yet', { billing: { schema: 'billing-store/v1', invoices: {} } }],
    ['only Draws exists, with no jobs yet', { draws: { schema: 'draws-store/v1', jobs: {} } }],
    ['records from before kept papers, and kept papers with every optional field absent or null', {
      billing: {
        invoices: {
          draft: { invoiceId: 'draft', status: 'draft', draft: { lines: [] } },
          drafted: { invoiceId: 'drafted', status: 'draft', issue: null, void: null },
          before: { invoiceId: 'before', number: 'INV-0001', status: 'issued', issue: { issuedAt: '2026-01-01T00:00:00Z' }, void: null },
          legacyDraw: { invoiceId: 'legacyDraw', number: 'INV-0002', status: 'void', packetPaper: reference(other), issue: { issuedAt: '2026-01-01T00:00:00Z' }, void: { reason: 'synthetic', packetPaper: reference(other) } },
          published: { invoiceId: 'published', number: 'INV-0003', status: 'issued', issue: { paper: reference(other), invoiceLayout: 1 }, void: null },
          staged: { invoiceId: 'staged', number: 'INV-0004', status: 'void', issue: { paper: reference(other), paperStaged: true, invoiceLayout: 1 }, void: { paper: reference(other), paperStaged: true } },
        },
      },
      draws: {
        jobs: {
          old: { revision: 2, book: { draws: [{ drawId: 'd0', status: 'draft', issue: null }, { drawId: 'd1', status: 'issued', issue: { drawNumber: 1 } }] } },
          pending: { revision: 2, book: { acceptedPackets: [], draws: [{ drawId: 'd1', status: 'issued', issue: { drawNumber: 1, paper: reference(other), preparedInvoice: { sequence: 1 } } }] } },
          prepared: { revision: 2, book: { draws: [{ drawId: 'd1', status: 'issued', issue: { drawNumber: 1, preparedInvoice: { invoicePaper: reference(other), invoiceLayout: 1 } } }] } },
          accepted: {
            revision: 3,
            book: {
              draws: [],
              acceptedPackets: [
                { estimateRevision: 1, packet: {} },
                { estimateRevision: 2, proposalPaper: reference(proposal), proposalPaperStaged: true, proposalLayout: 1 },
                { estimateRevision: 3, proposalPaper: reference(proposal), proposalLayout: 1, contractPaper: reference(other), contractLayout: 1 },
                { estimateRevision: 4, proposalPaper: reference(proposal), proposalLayout: 1, contractPaper: reference(other), contractLayout: 1, contractProposalPaper: reference(proposal) },
              ],
            },
          },
        },
      },
    }],
  ];
  for (const [name, written] of states) {
    const data = partialAndWhole(t, name, 'invoice');
    if (written.billing !== undefined) writeFileSync(join(data.directory, 'billing.json'), JSON.stringify(written.billing));
    if (written.draws !== undefined) writeFileSync(join(data.directory, 'draws.json'), JSON.stringify(written.draws));
    assert.notEqual(backup.committedPaperDigests(data.directory), undefined, name);
    assert.deepEqual(recover(data.directory), { removed: 2, kept: 0 }, name);
    assert.equal(existsSync(data.stage), false, `${name}: the whole stage`);
    assert.equal(existsSync(data.moved.path), false, `${name}: the moved remainder`);
    assert.deepEqual(stageRecords(data.paper), [], `${name}: both records retire`);
    assert.deepEqual(reclaims(data.paper), [], name);
  }
});

test('a restart after a partial removal keeps the rest while either ledger is unreadable, invalid or names it, then resumes once both are valid', (t) => {
  const { directory, paper } = tempData(t);
  writeFileSync(join(directory, 'billing.json'), JSON.stringify({ invoices: {} }));
  const kept = paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic partially removed\n'), info, 'invoice');
  const [record] = stageRecords(paper);
  const removed = interruptSecondRemoval(t);
  assert.deepEqual(recover(directory), { removed: 0, kept: 1 });
  removed.release();
  const moved = assertGenuinelyPartial(paper, removed);
  const recordBytes = readFileSync(join(paper, record!));

  const valid = { billing: JSON.stringify({ invoices: {} }), draws: JSON.stringify({ jobs: {} }) };
  const states: Array<[string, { billing?: string; draws?: string; drawsFolder?: boolean }]> = [
    ['Billing ledger cut short', { billing: '{"invoices":' }],
    ['Draws record cut short', { draws: '{"jobs":' }],
    ['Draws record that is an array', { draws: '[]' }],
    ['Draws record replaced by a folder', { drawsFolder: true }],
    ['Draws book with a malformed acceptedPackets', { draws: JSON.stringify({ jobs: { J: { book: { acceptedPackets: 'x', draws: [] } } } }) }],
    ['a reference to another paper with no preview digest', { billing: JSON.stringify({ invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: 'd'.repeat(64) } } } } }) }],
    ['a current reference to the same digest', { billing: JSON.stringify({ invoices: { a: { invoiceId: 'a', issue: { paper: { sha256: kept.sha256, previewSha256: 'e'.repeat(64) }, invoiceLayout: 1 } } } }) }],
  ];
  for (const [name, state] of states) {
    rmSync(join(directory, 'draws.json'), { recursive: true, force: true });
    writeFileSync(join(directory, 'billing.json'), state.billing ?? valid.billing);
    if (state.drawsFolder) mkdirSync(join(directory, 'draws.json'));
    else writeFileSync(join(directory, 'draws.json'), state.draws ?? valid.draws);
    // A new pass, as after a restart.
    assert.deepEqual(recover(directory), { removed: 0, kept: 1 }, name);
    assert.deepEqual(readdirSync(moved.path), [moved.left], `${name}: the remaining file stays`);
    assert.deepEqual(readFileSync(join(moved.path, moved.left)), moved.bytes, `${name}: byte for byte`);
    assert.deepEqual(readFileSync(join(paper, record!)), recordBytes, `${name}: the owner record is untouched`);
  }

  // Both ledgers readable, valid and naming no reference to it: the verified removal resumes and the record retires.
  rmSync(join(directory, 'draws.json'), { recursive: true, force: true });
  writeFileSync(join(directory, 'billing.json'), valid.billing);
  writeFileSync(join(directory, 'draws.json'), valid.draws);
  assert.deepEqual(recover(directory), { removed: 1, kept: 0 });
  assert.equal(existsSync(moved.path), false);
  assert.deepEqual(stageRecords(paper), []);
  assert.deepEqual(reclaims(paper), []);
});

test('crash windows: before the rename, after it, and losing the stage name to another writer', (t) => {
  // Stopped after the stage record and before the rename: the folder never moved, so the record retires and the scratch
  // record reclaims the scratch folder.
  {
    const { directory, paper } = tempData(t);
    const restoreRename = mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
      if (scratchPattern.test(basename(String(from)))) throw Object.assign(new Error('EIO: synthetic stop before the rename'), { code: 'EIO' });
      return real(from, to);
    }) as typeof fs.renameSync);
    const restoreUnlink = mockFs(t, 'unlinkSync', () => (() => {
      throw Object.assign(new Error('EIO: synthetic stop before cleanup'), { code: 'EIO' });
    }) as typeof fs.unlinkSync);
    assert.throws(() => paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic stopped\n'), info, 'invoice'), /EIO/);
    restoreRename();
    restoreUnlink();
    assert.equal(stageRecords(paper).length, 1);
    assert.equal(listed(paper, scratchPattern).length, 1);
    assert.deepEqual(recoverPaperScratch(directory), { removed: 1, kept: 0 });
    assert.deepEqual(recover(directory), { removed: 1, kept: 0 });
    assert.deepEqual(readdirSync(paper), []);
  }
  // Stopped after the rename, before the scratch record retired: the stage is owned and, unreferenced, reclaimed.
  {
    const { directory, paper } = tempData(t);
    const restoreUnlink = mockFs(t, 'unlinkSync', () => (() => {
      throw Object.assign(new Error('EIO: synthetic stop before cleanup'), { code: 'EIO' });
    }) as typeof fs.unlinkSync);
    const kept = paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic stopped after rename\n'), info, 'proposal');
    restoreUnlink();
    assert.equal(listed(paper, /^\.staging-scratch\+/).length, 1);
    assert.deepEqual(recoverPaperScratch(directory), { removed: 1, kept: 0 }, 'the scratch record names a folder that moved');
    assert.ok(existsSync(join(paper, `.staging-proposal-${kept.sha256}`)), 'scratch recovery never touches the stage');
    assert.deepEqual(recover(directory), { removed: 1, kept: 0 });
    assert.deepEqual(readdirSync(paper), []);
  }
  // Another writer's folder takes the stage name first: this keep never owned it and retires its record; the winner,
  // which has no record, is never reclaimed.
  {
    const { directory, paper } = tempData(t);
    const bytes = Buffer.from('%PDF-1.4 synthetic race\n');
    const stage = join(paper, `.staging-invoice-${sha(bytes)}`);
    mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === stage && !existsSync(stage)) {
        mkdirSync(stage);
        for (const child of ['file.pdf', 'file.json']) writeFileSync(join(stage, child), readFileSync(join(String(from), child)));
        throw Object.assign(new Error('EPERM: synthetic destination exists'), { code: 'EPERM' });
      }
      return real(from, to);
    }) as typeof fs.renameSync);
    const kept = paperStore(directory).keep(bytes, info, 'invoice');
    assert.equal(kept.sha256, sha(bytes));
    assert.deepEqual(stageRecords(paper), [], 'no ownership passed to a name another writer took');
    assert.deepEqual(listed(paper, scratchPattern), []);
    assert.deepEqual(recover(directory), { removed: 0, kept: 0 });
    assert.deepEqual(readdirSync(stage).sort(), ['file.json', 'file.pdf']);
  }
});

test('a committed stage survives the pass, catch-up publishes it, backups keep archiving it, and its record then retires', (t) => {
  const { directory, paper } = tempData(t);
  const env = draftInvoice(directory);
  // The issue commits, then its publication is interrupted: the committed reference still names the stage.
  const restore = mockFs(t, 'renameSync', (real) => ((from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes('.staging-invoice-')) throw new Error('Synthetic interruption after the issue committed');
    return real(from, to);
  }) as typeof fs.renameSync);
  ok(env.call('billing.issue_invoice', env.issue));
  restore();
  const committed = env.invoice().issue!.paper!.sha256;
  assert.equal(env.invoice().issue?.paperStaged, true);
  const abandoned = paperStore(directory).keep(Buffer.from('%PDF-1.4 synthetic abandoned beside it\n'), info, 'invoice');

  const before = backup.backupManifest(directory, '2041-04-07T12:00:00.000Z');
  assert.ok(before.entries.some((entry) => entry.path === `paper/${committed}/file.pdf`), 'the committed stage is archived canonically');
  assert.equal(before.entries.some((entry) => entry.path.includes(abandoned.sha256)), false, 'the abandoned stage never is');

  assert.deepEqual(recover(directory), { removed: 1, kept: 1 });
  assert.ok(existsSync(join(paper, `.staging-invoice-${committed}`)));
  const after = backup.backupManifest(directory, '2041-04-07T12:00:00.000Z');
  assert.deepEqual(after.entries, before.entries, 'the backup holds the same files');
  assert.deepEqual(after.leftOut.filter((path) => !path.includes(abandoned.sha256) && !stageRecordPattern.test(basename(path))),
    before.leftOut.filter((path) => !path.includes(abandoned.sha256) && !stageRecordPattern.test(basename(path))));

  const failures: unknown[] = [];
  catchUpInvoicePapers(env.billing, (_id, error) => failures.push(error));
  assert.deepEqual(failures, []);
  assert.equal(env.invoice().issue?.paperStaged, undefined);
  assert.deepEqual(stageRecords(paper), [], 'publication retired the record of the folder it moved');
  assert.deepEqual(recover(directory), { removed: 0, kept: 0 });
  assert.ok(existsSync(join(paper, committed, 'file.pdf')));
  const papers = (entries: Array<{ path: string }>) => entries.filter((entry) => entry.path.startsWith('paper/'));
  assert.deepEqual(papers(backup.backupManifest(directory, '2041-04-07T12:00:00.000Z').entries), papers(before.entries), 'the same kept PDF, now canonical');
});

/** A real Windows reader holding one file with FileShare.Read, released by a signal file or after `maxHoldMs`. */
function holdFileShareRead(filePath: string, signalsDir: string, maxHoldMs = 60_000) {
  mkdirSync(signalsDir, { recursive: true });
  const locked = join(signalsDir, 'locked');
  const release = join(signalsDir, 'release');
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    `$h = [System.IO.File]::Open(${quote(filePath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `New-Item -ItemType File -Path ${quote(locked)} | Out-Null`,
    `$deadline = (Get-Date).AddMilliseconds(${maxHoldMs})`,
    `while (-not (Test-Path ${quote(release)}) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 10 }`,
    '$h.Dispose()',
  ].join('; ');
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  const exited = once(child, 'exit');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  while (!existsSync(locked)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error('the native FileShare.Read helper did not acquire the handle');
    Atomics.wait(sleeper, 0, 0, 10);
  }
  return { release: () => writeFileSync(release, ''), exited };
}

async function until(condition: () => boolean, label: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('native Windows: the real listener keeps a stage held with FileShare.Read, reclaims it on an idle pass once released, and the same request then issues once', {
  skip: process.platform !== 'win32' && 'needs native Windows file sharing',
}, async (t) => {
  const { root, directory, paper } = tempData(t);
  // The listener runs on the real clock, so the refused attempt does too, with the issue date it would default to.
  const clock = { now: () => new Date().toISOString(), issueDate: new Date().toLocaleDateString('en-CA') };
  const left = abandonedIssue(t, directory, paper, clock);
  const signals = join(root, 'signals');
  const reader = holdFileShareRead(join(left.stagePath, 'file.pdf'), signals);
  let released = false;
  // The real listen.ts in its own process on this data folder. Test-only preload: an ephemeral port instead of 5199,
  // and a short idle interval instead of 30 s. Startup and idle recovery are the listener's own code.
  const preload = join(root, 'listener-preload.mjs');
  writeFileSync(preload, [
    "import http from 'node:http';",
    'const listen = http.Server.prototype.listen;',
    'http.Server.prototype.listen = function (port, ...rest) {',
    "  if (port !== 5199) return listen.call(this, port, ...rest);",
    "  this.once('listening', () => process.stdout.write(`synthetic port ${this.address().port}\\n`));",
    '  return listen.call(this, 0, ...rest);',
    '};',
    'const every = globalThis.setInterval;',
    'globalThis.setInterval = (fn, ms, ...args) => every(fn, ms === 30_000 ? 200 : ms, ...args);',
  ].join('\n'));
  const listener = spawn(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(preload).href, resolve('server/listen.ts')], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  listener.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  listener.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const stopped = once(listener, 'exit');
  t.after(async () => {
    if (listener.exitCode === null) {
      listener.kill();
      await stopped;
    }
    if (!released) {
      reader.release();
      await reader.exited;
    }
  });
  try {
    await until(() => /local api pid \d+/.test(stdout) && /synthetic port \d+/.test(stdout), 'the listener to start');
    const port = Number(/synthetic port (\d+)/.exec(stdout)![1]);
    // Startup: the rename out of the stage name is refused while the PDF is held, and everything stays.
    assert.match(stderr, /paper stages kept: 1/);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.deepEqual(readFileSync(join(left.stagePath, 'file.pdf')), left.pdf, 'several idle passes later the stage is still whole');
    assert.deepEqual(stageRecords(paper), [left.record]);
    assert.deepEqual(reclaims(paper), []);

    reader.release();
    released = true;
    const [exitCode] = await reader.exited;
    assert.equal(exitCode, 0);
    await until(() => !existsSync(left.stagePath) && stageRecords(paper).length === 0 && reclaims(paper).length === 0, 'an idle pass to reclaim the stage');
    assert.match(stderr, /paper stages kept: 1/, 'reported once, by startup');
    assert.deepEqual(left.ledgerBytes(), left.ledgerBefore, 'nothing committed changed');

    const answer = await new Promise<{ status: number; text: string }>((resolveAnswer, reject) => {
      const sent = httpRequest(`http://127.0.0.1:${port}/api/operations/billing.issue_invoice`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).on('end', () => resolveAnswer({ status: response.statusCode ?? 0, text }));
        response.on('error', reject);
      });
      sent.on('error', reject);
      sent.end(JSON.stringify({ actor, input: left.issue }));
    });
    assert.equal(answer.status, 200, answer.text);
    // The same PDF bytes; its metadata records the committed issue's own time.
    assertIssuedOnce(draftView(directory, left.invoiceId), directory, { sha256: left.sha256, pdf: left.pdf });
  } finally {
    if (listener.exitCode === null) {
      listener.kill();
      await stopped;
    }
  }
});

/** Read-only views of the store a separate listener wrote. */
function draftView(directory: string, invoiceId: string) {
  const billing = billingStoreFor(createJobStore(directory));
  return { billing, invoice: () => billing.read().invoices[invoiceId]! } as unknown as ReturnType<typeof draftInvoice>;
}
