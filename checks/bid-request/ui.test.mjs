import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import './model.js';

const entry = process.env.BID_REHEARSAL_HAPPY_DOM_ENTRY;
const { Window } = entry ? await import(pathToFileURL(entry).href) : {};
const html = readFileSync(new URL('index.html', import.meta.url), 'utf8').replace(/<script\b[^>]*><\/script>/g, '');
const ui = readFileSync(new URL('ui.js', import.meta.url), 'utf8');
const model = globalThis.BidRehearsal;
const a1 = 'SYN-PLAN-A-V1';
const a2 = 'SYN-PLAN-A-V2';
const b1 = 'SYN-PLAN-B-V1';
const sharedContacts = ['foundation-shared', 'excavation-shared'];
const kitBcc = ['shop-a@example.invalid', 'shared@example.invalid', 'shop-b@example.invalid'];
const newSubject = 'Synthetic replacement subject';
const firstId = 'SYN-REQUEST-R7';

const uiTest = (name, run) => test(name, {
  skip: !Window && 'Set BID_REHEARSAL_HAPPY_DOM_ENTRY to the installed Happy DOM entry.',
  timeout: 15_000,
}, run);

async function until(check, message) {
  const deadline = Date.now() + 3_000;
  do {
    if (await check()) return;
    await setTimeout(5);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function page(t, service, client = 'a') {
  const window = new Window({ url: 'file:///synthetic/index.html#client-' + client });
  t.after(() => window.happyDOM.close());
  window.document.write(html);
  const el = (id) => window.document.getElementById(id);
  const click = (id) => el(id).click();
  const event = (name) => new window.Event(name, { bubbles: true });
  const calls = [];
  let nextPreview;

  // The simulator runs the page's event handlers against a shared in-memory service.
  // Only the browser database open and the DOM's Option constructor need adapters.
  const indexedDB = { open() {
    const opening = { result: {} };
    queueMicrotask(() => opening.onsuccess());
    return opening;
  } };
  const Option = function (text, value) {
    const option = window.document.createElement('option');
    option.textContent = text;
    option.value = value;
    return option;
  };
  const call = async (name, args) => {
    calls.push(name);
    const gate = name === 'bid.prepare' ? nextPreview : undefined;
    if (gate) nextPreview = undefined;
    const answer = await service.call(name, args);
    if (gate) {
      gate.entered.resolve();
      await gate.release.promise;
    }
    return answer;
  };
  runInNewContext(ui, {
    document: window.document,
    location: window.location,
    URL,
    indexedDB,
    Option,
    BidRehearsal: { ...model, createRehearsal: () => ({ ...service, call }) },
  }, { filename: 'ui.js' });
  await until(() => !el('rehearsal').hidden, 'Rehearsal did not open.');

  return {
    el, click, calls,
    async open(id = 'open-review') {
      click(id);
      await until(() => !el('editor').hidden, 'Editor did not open.');
    },
    async preview(evidence) {
      click('prepare');
      await until(() => !el('preview').hidden && el('preview-evidence').textContent.includes(evidence),
        'Preview did not show ' + evidence);
    },
    input(id, value) {
      el(id).value = value;
      el(id).dispatchEvent(event('input'));
    },
    toggleContact(id) {
      el('trades').querySelector('input[value="' + id + '"]').click();
    },
    selectedContacts() {
      return Array.from(el('trades').querySelectorAll('input:checked'), (input) => input.value);
    },
    delayPreview() {
      const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
      nextPreview = gate;
      return { entered: gate.entered.promise, release: gate.release.resolve };
    },
    dispatchConfirm() {
      el('confirm').dispatchEvent(event('click'));
    },
  };
}

const read = (service) => service.call('rehearsal.state');
const recorded = (view) => JSON.parse(view.el('recorded').textContent);
const confirmCalls = (view) => view.calls.filter((name) => name === 'bid.confirm').length;
const assertPlanBytes = (envelope, aVersion = a2) => assert.deepEqual(
  envelope.files.map(({ fileId, bytesHex }) => [fileId, bytesHex]),
  [[aVersion, aVersion === a2 ? '61320a' : '61310a'], [b1, '62310a']],
);

async function seedRequest(service) {
  const review = await service.call('bid.prepare');
  assert.equal((await service.call('bid.confirm', { reviewId: review.reviewId, approve: true })).status, 'verified');
}

for (const resend of [false, true]) {
  uiTest('page · a delayed replacement cannot consume a click for ' + (resend ? 'a resend' : 'an initial request'), async (t) => {
    const service = model.createRehearsal();
    await service.call('rehearsal.edit', { fileIds: [a2, b1] });
    if (resend) await seedRequest(service);
    const a = await page(t, service);
    const b = await page(t, service, 'b');
    await a.open(resend ? 'review-resend' : 'open-review');
    await a.preview('hex 61320a');
    assert.doesNotMatch(a.el('preview-evidence').textContent, /electrical-a@|Synthetic replacement subject/);
    assert.match(a.el('memberships').textContent, /4 trade memberships.*3 unique BCC/);
    await b.open();
    b.toggleContact('electrical-a');
    b.input('subject', newSubject);
    await until(async () => (await read(service)).draft.subject === newSubject, 'Client B did not save its changes.');
    const before = await read(service);

    const gate = a.delayPreview();
    a.click('prepare');
    const disabledAtClick = a.el('confirm').disabled;
    try {
      await gate.entered;
      a.click('confirm');
      a.dispatchConfirm();
    } finally {
      gate.release();
    }
    await until(() => !a.el('preview').hidden && a.el('preview-evidence').textContent.includes(newSubject),
      'Replacement preview did not appear.');
    await setImmediate();
    const unapproved = await read(service);
    assert.deepEqual(unapproved.recorded, before.recorded);
    assert.deepEqual(unapproved.requests, before.requests);
    assert.equal(disabledAtClick, true);
    assert.equal(confirmCalls(a), 0);
    assert.match(a.el('preview-evidence').textContent, /electrical-a@example\.invalid/);

    a.click('confirm');
    await until(() => recorded(a).length === before.submissions + 1, 'Explicit new confirmation did not record.');
    const envelope = recorded(a).at(-1).envelope;
    assert.equal(envelope.subject, newSubject);
    assert.deepEqual(envelope.bcc, [...kitBcc, 'electrical-a@example.invalid']);
    assertPlanBytes(envelope);
    assert.deepEqual([envelope.to, envelope.cc], [[], []]);
    assert.equal(confirmCalls(a), 1);
  });
}

for (const stale of [false, true]) {
  uiTest('page · draft controls match a shared preview ' + (stale ? 'after stale refusal' : 'on the first preview'), async (t) => {
    const service = model.createRehearsal();
    const a = await page(t, service);
    const b = await page(t, service, 'b');
    await a.open();
    if (stale) await a.preview('hex 61310a');
    await b.open();
    b.input('picker-SYN-PLAN-A', a2);
    b.input('sender', 'alternate');
    b.toggleContact('foundation-shop-a');
    b.toggleContact('excavation-shop-b');
    b.input('subject', newSubject);
    await until(async () => (await read(service)).draft.subject === newSubject, 'Client B did not save the edits.');

    if (stale) {
      a.click('confirm');
      await until(() => a.el('notice').textContent.includes('The evidence changed'), 'Stale review was not refused.');
      assert.equal(a.el('confirm').disabled, true);
    }
    assert.equal((await read(service)).submissions, 0);
    await a.preview('hex 61320a');
    assert.equal(a.el('picker-SYN-PLAN-A').value, a2);
    assert.equal(a.el('picker-SYN-PLAN-B').value, b1);
    assert.equal(a.el('sender').value, 'alternate');
    assert.equal(a.el('subject').value, newSubject);
    assert.equal(a.el('note').value, a.el('preview-note').textContent);
    assert.deepEqual(a.selectedContacts(), sharedContacts);
    assert.match(a.el('preview-evidence').textContent, /alternate-contractor@example\.invalid/);
    assert.doesNotMatch(a.el('preview-evidence').textContent, /shop-[ab]@/);
    assert.match(a.el('memberships').textContent, /2 trade memberships.*1 unique BCC/);
    assert.equal((await read(service)).submissions, 0);

    a.click('confirm');
    await until(() => recorded(a).length === 1, 'Explicit confirmation did not record the reconciled envelope.');
    const { envelope } = recorded(a)[0];
    assert.deepEqual(envelope.bcc, ['shared@example.invalid']);
    assert.equal(envelope.from, 'alternate-contractor@example.invalid');
    assert.equal(envelope.subject, newSubject);
    assertPlanBytes(envelope);
  });
}

uiTest('page · newer input during preparation survives and selection edits preserve other client changes', async (t) => {
  const service = model.createRehearsal();
  const a = await page(t, service);
  await a.open();
  await service.call('rehearsal.edit', { fileIds: [a2, b1], contactIds: sharedContacts, senderId: 'alternate' });

  const note = 'Use the synthetic revised plan for this estimate.\nThanks.';
  const gate = a.delayPreview();
  a.click('prepare');
  try {
    await gate.entered;
    a.input('subject', 'First keystrokes');
    a.input('subject', newSubject);
    a.input('note', note);
    a.toggleContact('electrical-a');
    a.input('picker-SYN-PLAN-B', '');
    a.dispatchConfirm();
  } finally {
    gate.release();
  }
  await until(async () => !(await read(service)).draft.fileIds.includes(b1), 'Delayed input did not persist.');
  assert.equal(a.el('subject').value, newSubject);
  assert.equal(a.el('note').value, note);
  assert.equal(a.el('confirm').disabled, true);
  assert.match(a.el('notice').textContent, /Preview again/);
  assert.equal((await read(service)).submissions, 0);
  assert.equal(confirmCalls(a), 0);

  await a.preview(newSubject);
  assert.equal(a.el('preview-note').textContent, note);
  assert.equal(a.el('sender').value, 'alternate');
  assert.equal(a.el('picker-SYN-PLAN-A').value, a2);
  assert.equal(a.el('picker-SYN-PLAN-B').value, '');
  assert.deepEqual(a.selectedContacts(), [...sharedContacts, 'electrical-a']);
  a.click('confirm');
  await until(() => recorded(a).length === 1, 'Newer reviewed draft did not record.');
  const { envelope } = recorded(a)[0];
  assert.deepEqual(envelope.bcc, ['shared@example.invalid', 'electrical-a@example.invalid']);
  assert.deepEqual(envelope.files.map(({ fileId, bytesHex }) => [fileId, bytesHex]), [[a2, '61320a']]);
  assert.equal(envelope.note, note);
});

uiTest('page · a failed delayed preview keeps the prior approval unavailable', async (t) => {
  const service = model.createRehearsal();
  await service.call('rehearsal.edit', { fileIds: [a2, b1] });
  const a = await page(t, service);
  await a.open();
  await a.preview('hex 61320a');
  await service.call('rehearsal.edit', { subject: '' });
  const gate = a.delayPreview();
  a.click('prepare');
  try {
    await gate.entered;
    a.dispatchConfirm();
  } finally {
    gate.release();
  }
  await until(() => a.el('notice').textContent.includes('Enter a subject.'), 'Missing subject did not surface.');
  await setImmediate();
  assert.equal(a.el('confirm').disabled, true);
  assert.equal(confirmCalls(a), 0);
  assert.equal((await read(service)).submissions, 0);
  a.input('subject', newSubject);
  await a.preview(newSubject);
  assert.equal((await read(service)).submissions, 0);
  a.click('confirm');
  await until(() => recorded(a).length === 1, 'Follow-up confirmation did not record.');
});

for (const resend of [false, true]) {
  uiTest('page · the supplied v2 instruction blocks ' + (resend ? 'a mismatched resend' : 'a mismatched first request'), async (t) => {
    const service = model.createRehearsal();
    if (resend) {
      await service.call('rehearsal.edit', { fileIds: [a2, b1] });
      await seedRequest(service);
      await service.call('rehearsal.edit', { fileIds: [a1, b1] });
    }
    const a = await page(t, service);
    const before = await read(service);
    await a.open(resend ? 'review-resend' : 'open-review');

    async function refuse(evidence) {
      await a.preview(evidence);
      assert.match(a.el('preview-note').textContent, /Please use Plan A v2 in place of v1\./);
      const warning = a.el('notice').textContent;
      a.click('confirm');
      await until(() => a.el('confirm').disabled || recorded(a).length > before.submissions,
        'Mismatched confirmation did not settle.');
      const state = await read(service);
      assert.deepEqual(state.recorded, before.recorded);
      assert.deepEqual(state.requests, before.requests);
      assert.match(warning, /Plan A v2.*edit the note.*preview again/);
    }

    await refuse('hex 61310a');
    a.input('picker-SYN-PLAN-A', '');
    await refuse('hex 62310a');
    assert.equal(a.el('preview-evidence').textContent.includes(a1), false);

    a.input('picker-SYN-PLAN-A', resend ? a1 : a2);
    const customSubject = 'Estimate request for synthetic Plan A v1';
    const customNote = 'Please use Plan A v1 and Plan B v1 for this synthetic estimate.';
    if (resend) {
      a.input('subject', customSubject);
      a.input('note', customNote);
    }
    await a.preview(resend ? 'hex 61310a' : 'hex 61320a');
    assert.equal((await read(service)).submissions, before.submissions);
    a.click('confirm');
    await until(() => recorded(a).length === before.submissions + 1, 'Matching preview did not record.');
    const { envelope } = recorded(a).at(-1);
    assertPlanBytes(envelope, resend ? a1 : a2);
    assert.equal(envelope.subject, resend ? customSubject : before.draft.subject);
    assert.equal(envelope.note, resend ? customNote : before.draft.note);
  });
}

uiTest('page · the shared exercise records 0,0,1,1,2 with same-receipt replay', async (t) => {
  const service = model.createRehearsal();
  const a = await page(t, service);
  const b = await page(t, service, 'b');
  const counts = [];
  const count = async () => counts.push((await read(service)).submissions);
  a.click('finish');
  await until(() => !a.el('prompt').hidden, 'Completion prompt did not open.');
  a.click('decline');
  await until(() => a.el('prompt').hidden, 'Completion prompt did not close.');
  b.click('reopen');
  await until(() => b.el('client-facts').textContent.endsWith('offered 1'), 'Reopen did not show the prompt count.');
  assert.equal(b.el('prompt').hidden, true);
  await count();

  await a.open();
  await a.preview('hex 61310a');
  await b.open();
  b.input('picker-SYN-PLAN-A', a2);
  await until(async () => (await read(service)).draft.fileIds.includes(a2), 'Plan A v2 did not persist.');
  a.click('confirm');
  await until(() => a.el('notice').textContent.includes('The evidence changed'), 'Old preview did not refuse.');
  await count();

  await a.preview('hex 61320a');
  assert.match(a.el('memberships').textContent, /4 trade memberships.*3 unique BCC/);
  a.click('drop-reply');
  a.click('confirm');
  await until(() => a.el('result').textContent.includes(firstId + ' · unresolved'), 'Lost reply did not stay unresolved.');
  a.click('confirm');
  await until(() => a.el('notice').textContent.includes('Existing request ' + firstId), 'Repeat did not return the same request.');
  await count();

  b.click('reopen');
  await until(() => b.el('result').textContent.includes(firstId + ' · verified'), 'Other client did not verify the receipt.');
  b.click('check-receipt');
  await setImmediate();
  await count();

  await b.open('review-resend');
  await b.preview('hex 61320a');
  assert.equal((await read(service)).submissions, 1);
  b.click('confirm');
  await until(() => recorded(b).length === 2, 'Explicit resend did not record.');
  assert.deepEqual(recorded(b).map(({ requestId }) => requestId), [firstId, firstId + '-2']);
  for (const { envelope } of recorded(b)) {
    assertPlanBytes(envelope);
    assert.deepEqual(envelope.bcc, kitBcc);
    assert.deepEqual([envelope.to, envelope.cc], [[], []]);
  }
  await count();
  assert.deepEqual(counts, [0, 0, 1, 1, 2]);
});
