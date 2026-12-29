import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { terminalLine } from './rehearse.mjs';

const { createRehearsal, createFakeMail, memoryStore } = globalThis.BidRehearsal;
const revisedFiles = ['SYN-PLAN-A-V2', 'SYN-PLAN-B-V1'];
const firstId = 'SYN-REQUEST-R7';
const secondId = 'SYN-REQUEST-R7-2';
const bcc = ['shop-a@example.invalid', 'shared@example.invalid', 'shop-b@example.invalid'];
const kitFiles = [
  { planId: 'SYN-PLAN-A', fileId: 'SYN-PLAN-A-V2', fileName: 'Plan A v2.txt', version: 2, bytesHex: '61320a' },
  { planId: 'SYN-PLAN-B', fileId: 'SYN-PLAN-B-V1', fileName: 'Plan B v1.txt', version: 1, bytesHex: '62310a' },
];

function assertKitEnvelope(envelope) {
  assert.equal(envelope.from, 'contractor@example.invalid');
  assert.deepEqual(envelope.to, []);
  assert.deepEqual(envelope.cc, []);
  assert.deepEqual(envelope.bcc, bcc);
  assert.deepEqual(envelope.files, kitFiles);
  assert.equal(envelope.subject, 'Estimate request for SYN-ROUGH-07 | Plan A revised');
  assert.equal(envelope.note, 'We are planning project SYN-ROUGH-07. Please use Plan A v2 in place of v1. Plan B v1 is unchanged. Please reply with your estimate for your trade as soon as possible. If you have questions, reply to this email.');
}

const approve = (review, dropReply = false) => ({ reviewId: review.reviewId, approve: true, dropReply });

function client(io, style) {
  let nextId = 0;
  return async (name, args = {}) => {
    if (style === 'cli') return io(`${name} ${JSON.stringify(args)}`);
    const id = ++nextId;
    const response = await io(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: name.replace('.', '_'), arguments: args },
    }));
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, id);
    const answer = response.result.structuredContent;
    assert.deepEqual(JSON.parse(response.result.content[0].text), answer);
    assert.equal(response.result.isError, !answer.ok);
    return answer;
  };
}

function stdioClients(t, mode, styles) {
  const entry = fileURLToPath(new URL('rehearse.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, mode], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const io = async (line) => {
    child.stdin.write(`${line}\n`);
    const reply = await input.next();
    assert.equal(reply.done, false, stderr);
    return JSON.parse(reply.value);
  };
  t.after(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
  });
  return styles.map((style) => client(io, style));
}

async function exercise(first, second) {
  const counts = [];
  const count = async () => counts.push((await first('rehearsal.state')).submissions);
  assert.equal((await first('rehearsal.finish')).prompt, 'Send plans to bid group?');
  assert.equal((await first('rehearsal.not_now')).prompt, null);
  assert.equal((await second('rehearsal.reopen')).prompt, null);
  assert.equal((await second('rehearsal.finish')).prompt, null);
  assert.equal((await first('rehearsal.state')).promptCount, 1);
  await count();

  const old = await first('bid.prepare');
  assert.equal(old.preview.envelope.files[0].bytesHex, '61310a');
  await second('rehearsal.edit', { fileIds: revisedFiles });
  const stale = await first('bid.confirm', approve(old));
  assert.equal(stale.code, 'stale_review');
  assert.deepEqual(stale.changes.find(({ field }) => field === 'files').after, kitFiles);
  await count();

  const reviewed = await first('bid.prepare');
  const alsoReviewed = await second('bid.prepare');
  assert.notEqual(reviewed.reviewId, alsoReviewed.reviewId);
  assert.equal(reviewed.preview.contacts.length, 4);
  assert.deepEqual(reviewed.preview.contacts.map(({ tradeId }) => tradeId),
    ['foundation', 'foundation', 'excavation', 'excavation']);
  const { envelope } = reviewed.preview;
  assert.deepEqual(envelope.files.map(({ sha256 }) => sha256), [
    '333d36c15ed252b52c66eda5bf9c1ad3e730b6d6eef9401a336db63ccf7558e7',
    'e10a1287bfc72ab847878fa7737ea038aa327a3920d6c8c28b8e6484e013e913',
  ]);
  assertKitEnvelope({ ...envelope, files: envelope.files.map(({ sha256, ...file }) => file) });
  const reply = await first('bid.confirm', approve(reviewed, true));
  const repeated = await second('bid.confirm', approve(alsoReviewed));
  assert.equal(reply.requestId, firstId);
  assert.equal(reply.status, 'unresolved');
  assert.equal(repeated.requestId, firstId);
  assert.equal(repeated.replayed, true);
  const recorded = (await first('rehearsal.state')).recorded;
  assert.deepEqual(recorded.map(({ requestId }) => requestId), [firstId]);
  assertKitEnvelope(recorded[0].envelope);
  await count();

  const reopened = await second('rehearsal.reopen');
  assert.equal(reopened.prompt, null);
  assert.equal(reopened.requests[0].status, 'unresolved');
  assert.equal(reopened.requests[0].requestId, firstId);
  const lookedUp = await second('bid.result', { requestId: firstId });
  assert.equal(lookedUp.status, 'verified');
  assert.equal(lookedUp.requestId, firstId);
  await count();

  const ordinary = await second('bid.prepare');
  assert.equal((await second('bid.confirm', approve(ordinary))).requestId, firstId);
  const resend = await second('bid.prepare', { resendOf: firstId });
  assert.equal(resend.resendOf, firstId);
  assert.equal((await first('rehearsal.state')).submissions, 1);
  const confirmed = await second('bid.confirm', approve(resend));
  assert.equal(confirmed.requestId, secondId);
  assert.equal(confirmed.status, 'verified');
  assert.equal((await first('bid.confirm', approve(resend))).replayed, true);
  const final = await first('rehearsal.state');
  assert.deepEqual(final.recorded.map(({ requestId }) => requestId), [firstId, secondId]);
  assertKitEnvelope(final.recorded[1].envelope);
  await count();
  assert.deepEqual(counts, [0, 0, 1, 1, 2]);
}

for (const [mode, styles] of [
  ['cli', ['cli', 'cli']], ['mcp', ['mcp', 'mcp']], ['mixed', ['cli', 'mcp']],
]) {
  test(`${mode} stdio · kit counts 0,0,1,1,2 with same-ID replay`, { timeout: 15_000 }, async (t) => {
    await exercise(...stdioClients(t, mode, styles));
  });
}

test('ordinary Save leaves completion and prompt alone and changes the reviewed revision', async () => {
  const { call } = createRehearsal();
  assert.equal((await call('rehearsal.save')).prompt, null);
  assert.equal((await call('rehearsal.state')).job.roughComplete, false);
  assert.equal((await call('rehearsal.finish')).prompt, 'Send plans to bid group?');
  const review = await call('bid.prepare');
  assert.deepEqual(await call('rehearsal.save'), { ok: true, prompt: null, revision: 9 });
  assert.equal((await call('rehearsal.reopen')).prompt, null);
  assert.equal((await call('rehearsal.finish')).prompt, null);
  const refusal = await call('bid.confirm', approve(review));
  assert.deepEqual(refusal.changes, [{ field: 'revision', before: 8, after: 9 }]);
  const state = await call('rehearsal.state');
  assert.equal(state.submissions, 0);
  assert.equal(state.promptCount, 1);
});

const staleCases = [
  ['workspace', 'workspaceId', (state) => { state.workspaceId = 'SYN-SECOND-WORKSPACE'; }],
  ['Job', 'jobId', (state) => { state.job.id = 'SYN-SECOND-JOB'; }],
  ['sender choice', 'sender', (state) => { state.draft.senderId = 'alternate'; }],
  ['sender address', 'sender', (state) => { state.senders[0].address = 'another@example.invalid'; }],
  ['recipient address', 'contacts', (state) => { state.trades[0].contacts[0].address = 'changed@example.invalid'; }],
  ['membership with unchanged BCC', 'contacts', (state) => {
    state.draft.contactIds = state.draft.contactIds.filter((id) => id !== 'excavation-shared');
  }],
  ['subject', 'subject', (state) => { state.draft.subject += ' amended'; }],
  ['note', 'note', (state) => { state.draft.note += '\nAmended.'; }],
  ['filename', 'files', (state) => { state.files[1].fileName = 'Renamed synthetic file.txt'; }],
  ['same-label file identity', 'files', (state) => {
    state.files[1].fileId = 'SYN-REPLACEMENT-FILE';
    state.draft.fileIds[0] = 'SYN-REPLACEMENT-FILE';
  }],
  ['bytes under reused filename, ID and version', 'files', (state) => { state.files[1].bytesHex = '78320a'; }],
];

for (const [name, field, change] of staleCases) {
  test(`stale ${name} invalidates approval with zero reservations`, async () => {
    const store = memoryStore();
    const { call } = createRehearsal(store);
    await call('rehearsal.edit', { fileIds: revisedFiles });
    const review = await call('bid.prepare');
    const original = await store.read();
    await store.update(change);
    const answer = await call('bid.confirm', approve(review));
    assert.equal(answer.code, 'stale_review');
    const diff = answer.changes.find((item) => item.field === field);
    assert.ok(diff);
    assert.notDeepEqual(diff.before, diff.after);
    if (name.startsWith('bytes')) {
      assert.deepEqual(diff.before[0], { ...diff.after[0], bytesHex: '61320a' });
      assert.equal(diff.after[0].bytesHex, '78320a');
    }
    await store.update((state) => {
      const { workspaceId, job, senders, trades, files, draft } = original;
      Object.assign(state, { workspaceId, job, senders, trades, files, draft });
    });
    assert.equal((await call('bid.confirm', approve(review))).code, 'fresh_review_required');
    const state = await call('rehearsal.state');
    assert.equal(state.submissions, 0);
    assert.deepEqual(state.requests, []);
  });
}

test('missing evidence is visible and prevents an envelope even with other valid contact selections', async () => {
  const store = memoryStore();
  const { call } = createRehearsal(store);
  const state = await call('rehearsal.state');
  assert.equal(state.trades.length, 9);
  assert.ok(state.trades.every(({ contacts }) => contacts.length >= 2));
  const review = await call('bid.prepare');
  await call('rehearsal.edit', { contactIds: [...state.draft.contactIds, 'foundation-missing'], note: ' ' });
  await store.update((value) => { value.files.splice(0, 1); });
  const incomplete = await call('bid.prepare');
  assert.equal(incomplete.code, 'incomplete_review');
  assert.equal(incomplete.reviewId, undefined);
  assert.ok(incomplete.problems.some((problem) => problem.includes('missing a synthetic address')));
  assert.ok(incomplete.problems.some((problem) => problem.includes('available synthetic plan files')));
  assert.ok(incomplete.problems.includes('Enter a note.'));
  const stale = await call('bid.confirm', approve(review));
  assert.equal(stale.code, 'stale_review');
  assert.deepEqual(stale.problems, incomplete.problems);
  assert.equal((await call('bid.confirm', { reviewId: review.reviewId })).code, 'approval_required');
  assert.deepEqual((await call('rehearsal.state')).recorded, []);
});

test('rapid mixed-client confirmation reserves once before the effect and records immutable bytes', async () => {
  const store = memoryStore();
  const enter = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const fake = createFakeMail(store, {
    async beforeRecord() {
      calls += 1;
      enter.resolve();
      await release.promise;
    },
  });
  const rehearsal = createRehearsal(store, fake);
  const cli = client(terminalLine('cli', rehearsal), 'cli');
  const mcp = client(terminalLine('mcp', rehearsal), 'mcp');
  await cli('rehearsal.edit', { fileIds: revisedFiles });
  const first = await cli('bid.prepare');
  const second = await mcp('bid.prepare');
  const firstConfirm = cli('bid.confirm', approve(first, true));
  const secondConfirm = mcp('bid.confirm', approve(second));
  await enter.promise;
  try {
    const snapshot = await store.read();
    assert.equal(snapshot.requests.length, 1);
    assert.equal(snapshot.requests[0].status, 'pending');
    assert.deepEqual(snapshot.recorded, []);
    assertKitEnvelope(snapshot.requests[0].envelope);
    const replay = await secondConfirm;
    assert.equal(replay.replayed, true);
    assert.equal(replay.requestId, firstId);
    assert.equal((await mcp('bid.result', { requestId: firstId })).status, 'pending');
    await store.update((state) => { state.files[1].bytesHex = '78320a'; });
    await mcp('rehearsal.edit', { note: 'A later synthetic note.' });
  } finally {
    release.resolve();
  }
  assert.equal((await firstConfirm).status, 'unresolved');
  assert.equal(calls, 1);
  const recorded = (await mcp('rehearsal.reopen')).recorded;
  assert.equal(recorded.length, 1);
  assertKitEnvelope(recorded[0].envelope);
  assert.equal((await mcp('bid.result', { requestId: firstId })).status, 'verified');
});

test('missing and mismatched fake receipts block edits and resend until verification', async () => {
  const store = memoryStore();
  let fault;
  const fake = createFakeMail(store, {
    readReceipt(receipt) {
      if (!receipt || fault === 'missing') return null;
      if (fault === 'id') return { ...receipt, requestId: 'SYN-WRONG-REQUEST' };
      if (fault === 'bytes') receipt.envelope.files[0].bytesHex = '78320a';
      return receipt;
    },
  });
  const { call } = createRehearsal(store, fake);
  await call('rehearsal.edit', { fileIds: revisedFiles });
  const initial = await call('bid.prepare');
  assert.equal((await call('bid.confirm', approve(initial, true))).status, 'unresolved');
  assert.equal((await call('bid.result', { requestId: 'SYN-UNKNOWN' })).code, 'request_missing');
  await call('rehearsal.edit', { note: 'Another synthetic note.' });
  for (fault of ['missing', 'id', 'bytes']) {
    const result = await call('bid.result', { requestId: firstId });
    assert.equal(result.status, 'unresolved');
    assert.match(result.reason, fault === 'missing' ? /missing/ : /does not match/);
    assert.equal((await call('bid.prepare', { resendOf: firstId })).code, 'receipt_unresolved');
    assert.equal((await call('bid.confirm', approve(await call('bid.prepare')))).code, 'receipt_unresolved');
    assert.equal((await call('rehearsal.state')).submissions, 1);
  }
  fault = undefined;
  assert.equal((await call('bid.result', { requestId: firstId })).status, 'verified');
  assert.equal((await call('bid.confirm', approve(await call('bid.prepare')))).code, 'resend_review_required');
  const resend = await call('bid.prepare', { resendOf: firstId });
  fault = 'bytes';
  assert.equal((await call('bid.confirm', approve(resend))).code, 'receipt_unresolved');
  assert.equal((await call('rehearsal.state')).submissions, 1);
  fault = undefined;
  assert.equal((await call('bid.result', { requestId: firstId })).status, 'verified');
  assert.equal((await call('bid.confirm', approve(resend))).code, 'fresh_review_required');
  const reviewedAgain = await call('bid.prepare', { resendOf: firstId });
  assert.equal((await call('bid.confirm', approve(reviewedAgain))).requestId, secondId);
  const state = await call('rehearsal.state');
  assert.equal(state.submissions, 2);
  assertKitEnvelope(state.recorded[0].envelope);
  assert.equal(state.recorded[1].envelope.note, 'Another synthetic note.');
});

for (const mode of ['cli', 'mcp']) {
  test(`${mode} stdio · the supplied v2 instruction requires A v2 before a first request or resend`, { timeout: 15_000 }, async (t) => {
    const [call] = stdioClients(t, mode, [mode]);
    const originalFiles = ['SYN-PLAN-A-V1', 'SYN-PLAN-B-V1'];

    async function refuseMismatches(resendOf) {
      const before = await call('rehearsal.state');
      let lastReview;
      for (const fileIds of [originalFiles, ['SYN-PLAN-B-V1']]) {
        await call('rehearsal.edit', { fileIds });
        const review = await call('bid.prepare', { resendOf });
        assert.equal(review.ok, true);
        assert.deepEqual(review.preview.envelope.files.map(({ fileId }) => fileId), fileIds);
        assert.match(review.preview.envelope.note, /Please use Plan A v2 in place of v1\./);
        const refusal = await call('bid.confirm', approve(review));
        const after = await call('rehearsal.state');
        assert.deepEqual(after.recorded, before.recorded);
        assert.deepEqual(after.requests, before.requests);
        assert.equal(refusal.code, 'revised_plan_mismatch');
        assert.match(refusal.message, /Plan A v2.*edit the note.*preview again/);
        assert.match(review.confirmationProblem, /Plan A v2/);
        lastReview = review;
      }
      return lastReview;
    }

    const oldFirst = await refuseMismatches(null);
    await call('rehearsal.edit', { fileIds: revisedFiles });
    assert.equal((await call('bid.confirm', approve(oldFirst))).code, 'fresh_review_required');
    const first = await call('bid.prepare');
    assert.equal((await call('rehearsal.state')).submissions, 0);
    assert.equal((await call('bid.confirm', approve(first))).requestId, firstId);
    assertKitEnvelope((await call('rehearsal.state')).recorded[0].envelope);

    const oldResend = await refuseMismatches(firstId);
    const subject = 'Estimate request for the original synthetic plans';
    const note = 'Please use Plan A v1 and Plan B v1. Reply with the synthetic estimate.';
    await call('rehearsal.edit', { fileIds: originalFiles, subject, note });
    assert.equal((await call('bid.confirm', approve(oldResend))).code, 'fresh_review_required');
    const resend = await call('bid.prepare', { resendOf: firstId });
    assert.equal((await call('rehearsal.state')).submissions, 1);
    const confirmed = await call('bid.confirm', approve(resend));
    assert.equal(confirmed.requestId, secondId);
    assert.equal(confirmed.status, 'verified');
    const final = await call('rehearsal.state');
    assert.equal(final.submissions, 2);
    const envelope = final.recorded[1].envelope;
    assert.equal(envelope.subject, subject);
    assert.equal(envelope.note, note);
    assert.deepEqual(envelope.files.map(({ fileId, bytesHex }) => [fileId, bytesHex]), [
      [originalFiles[0], '61310a'], [originalFiles[1], '62310a'],
    ]);
  });
}
