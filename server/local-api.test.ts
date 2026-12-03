import { legacyEstimateForTest, wholeUnits } from '../src/estimate/compatibility-fixture.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { deriveDraft, formatQuantity, setManualCost, setQuantity, type EstimateTemplate, type StructuredEstimate } from '../src/estimate/model.ts';
import { keepTabCopy, readEstimateSnapshot, type JobSnapshot, type LocalRecord } from '../src/jobs/revision.ts';
import { createJobStore } from './job-store.ts';
import { handleApi, loopbackRejection } from './local-api.ts';

const templateOnDisk = JSON.parse(readFileSync(new URL('../src/estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate;

function structuredDraft(jobId: string): StructuredEstimate {
  return readEstimateSnapshot({ ...snapshot('Synthetic Customer'), jobId, draft: deriveDraft(templateOnDisk, jobId) }).draft!;
}

test('structured shape refusals name the entry through each app save route and catalog estimate reads', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-structure-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => void handleApi(store, request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const current = snapshot('Synthetic Customer');
  const jobId = current.jobId;
  const draft = structuredDraft(jobId);
  const [materials] = draft.lines;
  const [framing] = draft.items;
  const [rough] = draft.categories;
  const legacy = legacyEstimateForTest(draft);
  store.createJob(jobId, current);
  const invalid: [Record<string, unknown>, RegExp][] = [
    [{ ...draft, lines: [{ ...materials!, itemId: undefined }, ...draft.lines.slice(1)] }, /line materials needs a saved item/],
    [{ ...draft, items: [{ ...framing!, categoryId: 'missing-category' }, ...draft.items.slice(1)] }, /item framing needs a saved category/],
    [{ ...draft, lines: [{ ...materials!, categoryId: 'flooring' }, ...draft.lines.slice(1)] }, /line materials category must match item framing/],
    [{ ...draft, categories: [...draft.categories, rough!] }, /category rough-carpentry is listed twice/],
    [{ ...draft, items: [...draft.items, framing!] }, /item framing is listed twice/],
    [{ ...draft, lines: [...draft.lines, materials!] }, /line materials is listed twice/],
    [{ ...draft, items: undefined }, /requires both categories and items/],
    [{ ...legacy, lines: legacy.lines.map((line) => ({ ...line, itemId: 'framing' })) }, /line materials has an itemId without categories and items/],
    [{ ...draft, lines: [{ ...materials!, quantity: 10 }, ...draft.lines.slice(1)] }, /line materials quantity is not a line field/],
    [{ ...draft, lines: [{ ...materials!, quantityThousandths: undefined }, ...draft.lines.slice(1)] }, /line materials quantityThousandths must be a whole number or null/],
    [{ ...legacy, lines: [{ ...legacy.lines[0]!, quantityThousandths: 10000 }, ...legacy.lines.slice(1)] }, /line materials quantityThousandths is not a line field/],
    [{ ...draft, items: [...draft.items, { ...framing!, itemId: '.bad' }] }, /item at entry 3 needs a valid itemId/],
    [{ ...draft, categories: [...draft.categories, { ...rough!, categoryId: 'a'.repeat(82) }] }, /category at entry 3 needs a valid categoryId/],
    [{ ...draft, lines: [{ ...materials!, lineId: 'a?bad' }, ...draft.lines.slice(1)] }, /line at entry 1 needs a valid lineId/],
    [{ ...draft, categories: [{ ...rough!, name: '' }, ...draft.categories.slice(1)] }, /category rough-carpentry name/],
    [{ ...draft, items: [{ ...framing!, name: 'a'.repeat(501) }, ...draft.items.slice(1)] }, /item framing name/],
    [{ ...draft, items: [{ ...framing!, code: '0'.repeat(21) }, ...draft.items.slice(1)] }, /item framing code/],
  ];
  for (const [index, [invalidDraft, reason]] of invalid.entries()) {
    const invalidId = `SYN-INVALID-${index}`;
    const incoming = { ...current, draft: invalidDraft };
    const separate = { ...incoming, jobId: invalidId, draft: { ...invalidDraft, jobId: invalidId } };
    const create = await post('/api/jobs', { jobId: invalidId, snapshot: separate });
    const save = await post(`/api/jobs/${jobId}/draft`, { opId: `bad-${index}`, baseRevision: 1, snapshot: incoming });
    for (const result of [create, save]) {
      assert.equal(result.status, 400);
      const body = await result.json() as { error: string; reason: string };
      assert.equal(body.error, 'invalid_snapshot');
      assert.match(body.reason, reason);
    }
    assert.equal(store.readJob(invalidId), null);
    store.createJob(invalidId, JSON.parse(JSON.stringify(separate)) as JobSnapshot);
    for (const [operation, extra] of [
      ['estimate.read', {}],
      ['estimate.set_quantity', { baseRevision: 1, requestId: 'bad-edit', lineId: 'materials', quantity: 1 }],
    ] as const) {
      const result = await post(`/api/operations/${operation}`, { input: { jobId: invalidId, ...extra }, actor: { kind: 'agent' } });
      assert.equal(result.status, 400);
      const body = await result.json() as { error: { message: string } };
      assert.match(body.error.message, reason);
    }
    assert.equal(store.readJob(invalidId)?.revision, 1);
  }
  assert.deepEqual(store.readJob(jobId)?.snapshot, current);

  const large = { ...draft, items: [...draft.items, ...Array.from({ length: 950 }, (_, index) => ({
    itemId: `extra-${index}`, categoryId: rough!.categoryId, name: 'a'.repeat(500), code: '0'.repeat(20),
  }))] };
  const oversized = await post(`/api/jobs/${jobId}/draft`, { opId: 'too-big', baseRevision: 1, snapshot: { ...current, draft: large } });
  assert.equal((await oversized.json() as { error: string }).error, 'job_too_large');
  assert.equal(store.readJob(jobId)?.revision, 1);
});

test('an older flat tab cannot overwrite items in either stored estimate shape', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-upgrade-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => void handleApi(store, request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const current = snapshot('Synthetic Customer');
  const draft = structuredDraft(current.jobId);
  const flat = { ...current, draft: legacyEstimateForTest(draft) };
  store.createJob(current.jobId, flat);
  const save = (opId: string, baseRevision: number, snapshot: JobSnapshot) =>
    fetch(`http://127.0.0.1:${address.port}/api/jobs/${snapshot.jobId}/draft`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ opId, baseRevision, snapshot }),
    });
  const item = { itemId: `materials${'x'.repeat(72)}`, categoryId: 'rough-carpentry', name: 'Empty item', code: '' };
  const next = { ...current, draft: { ...draft, items: [...draft.items, item] } };
  assert.equal(item.itemId.length, 81);
  assert.equal((await save('structured', 1, next)).status, 200);
  const refused = await save('old-tab', 2, flat);
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { reason: string }).reason, 'this estimate has newer fields; reload the app');
  assert.deepEqual(store.readJob(current.jobId)?.snapshot, next);
  assert.deepEqual(store.readRevision(current.jobId, 1)?.snapshot, flat);

  const legacyJobId = 'SYN-LEGACY-ITEMS';
  const legacyFlat = { ...flat, jobId: legacyJobId, draft: { ...flat.draft, jobId: legacyJobId } };
  const legacyWithItems = {
    ...legacyFlat,
    draft: {
      ...legacyFlat.draft,
      categories: draft.categories,
      items: draft.items,
      lines: legacyFlat.draft.lines.map((line, index) => ({ ...line, itemId: draft.lines[index]!.itemId })),
    },
  };
  store.createJob(legacyJobId, legacyWithItems);
  const missingItems = await save('flat-over-items', 1, legacyFlat);
  assert.equal(missingItems.status, 400);
  assert.deepEqual(await missingItems.json(), {
    error: 'invalid_snapshot', code: 'invalid_input', reason: 'this estimate has items; reload the app',
  });
  assert.equal(store.readJob(legacyJobId)?.revision, 1);
  assert.deepEqual(store.readJob(legacyJobId)?.snapshot, legacyWithItems);
});

test('an oversized legacy quantity survives reads and edits to another line', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-legacy-quantity-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => void handleApi(store, request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const job = snapshot('Synthetic Customer');
  const jobId = job.jobId;
  const wholeQuantity = 9_000_000_000_000_001;
  const exactThousandths = BigInt(wholeQuantity) * 1000n;
  const legacy = legacyEstimateForTest(structuredDraft(jobId));
  const original = { ...job, draft: { ...legacy, lines: legacy.lines.map((line) =>
    line.lineId === 'carpet' ? { ...line, quantity: wholeQuantity } : line) } };
  store.createJob(jobId, original);
  const file = join(directory, 'jobs.json');
  const read = async () => {
    const result = await fetch(`${base}/api/jobs/${jobId}`);
    assert.equal(result.status, 200);
    return (await result.json() as { snapshot: JobSnapshot }).snapshot;
  };
  const lineQuantity = (saved: JobSnapshot, lineId: string) => saved.draft?.lines.find((line) => line.lineId === lineId)?.quantityThousandths;
  const save = (baseRevision: number, snapshot: JobSnapshot, opId: string) =>
    post(`/api/jobs/${jobId}/draft`, { opId, baseRevision, snapshot });
  const edit = (baseRevision: number, lineId: string, quantity: number) =>
    post('/api/operations/estimate.set_quantity', {
      actor: { kind: 'agent' }, input: { jobId, baseRevision, lineId, quantity, requestId: `quantity-${baseRevision}-${lineId}` },
    });

  const before = readFileSync(file);
  const shown = await read();
  await t.test('reading preserves the exact quantity and the original file', () => {
    assert.deepEqual(readFileSync(file), before);
    const value = lineQuantity(shown, 'carpet');
    assert.ok(value != null);
    assert.equal(BigInt(value), exactThousandths);
    assert.equal(formatQuantity(value), String(wholeQuantity));
  });

  await t.test('a catalog write to another line upgrades and retains the untouched quantity', async () => {
    const changed = await edit(1, 'materials', 11);
    assert.equal(changed.status, 200, await changed.text());
    const saved = await read();
    assert.equal(lineQuantity(saved, 'materials'), 11000);
    assert.equal(BigInt(lineQuantity(saved, 'carpet')!), exactThousandths);
    assert.deepEqual(store.readRevision(jobId, 1)?.snapshot, original);
  });

  await t.test('a whole-copy edit saves another line and refuses new oversized quantities', async () => {
    const current = await read();
    const revision = store.readJob(jobId)!.revision;
    const saved = await save(revision, { ...current, draft: setQuantity(current.draft!, 'materials', 12) }, 'unrelated-line');
    assert.equal(saved.status, 200, await saved.text());
    const after = await read();
    assert.equal(lineQuantity(after, 'materials'), 12000);
    assert.equal(BigInt(lineQuantity(after, 'carpet')!), exactThousandths);
    const afterDraft = readEstimateSnapshot(after).draft!;
    const badDraft = {
      ...afterDraft, lines: afterDraft.lines.map((line) => line.lineId === 'carpet' ?
        { ...line, quantityThousandths: String(exactThousandths + 1000n) } : line),
    };
    const badSync = await save(revision + 1, { ...after, draft: badDraft }, 'changed-legacy-quantity');
    const refusal = await badSync.json() as { code: string };
    assert.equal(badSync.status, 400, JSON.stringify(refusal));
    assert.equal(refusal.code, 'amount_out_of_range');
    const badEdit = await edit(revision + 1, 'materials', wholeQuantity);
    assert.equal(badEdit.status, 400);
    assert.equal((await badEdit.json() as { error: { code: string } }).error.code, 'amount_out_of_range');
    assert.equal(store.readJob(jobId)?.revision, revision + 1);

    const replacement = await edit(revision + 1, 'carpet', 2);
    assert.equal(replacement.status, 200, await replacement.text());
    assert.equal(lineQuantity(await read(), 'carpet'), 2000);
  });
});

function snapshot(customerName: string): JobSnapshot {
  return {
    jobId: 'SYN-JOB-1',
    customerName,
    customerPhone: '',
    siteLabel: '100 Synthetic Street',
    templateId: 'rough-bid-starter',
    draft: null,
    documents: [],
  };
}

test('request guards stay on loopback and reject the wrong metadata', () => {
  assert.equal(loopbackRejection('GET', { host: '127.0.0.1:5199' }), null);
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', 'content-type': 'application/json' }), null);
  assert.equal(loopbackRejection('POST', { host: 'example.invalid', 'content-type': 'application/json' }), 'foreign_host');
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', origin: 'http://example.invalid', 'content-type': 'application/json' }), 'foreign_origin');
  assert.equal(loopbackRejection('POST', { host: '127.0.0.1:5199', 'content-type': 'text/plain' }), 'unsupported_content_type');
});

test('the app sync route locks estimate prices and line identity, while a rename keeps its revision history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-estimate-lock-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => void handleApi(store, request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const original = snapshot('Synthetic Customer');
  const { jobId } = original;
  const draft: StructuredEstimate = { ...setQuantity(deriveDraft(templateOnDisk, jobId), 'exterior-doors', 2), taxRateBps: 0 };
  original.draft = draft;
  const { categories, items } = readEstimateSnapshot(original).draft!;
  const sync = (opId: string, updated: typeof draft, baseRevision = 1) =>
    post(`/api/jobs/${jobId}/draft`, { opId, baseRevision, snapshot: { ...original, draft: updated } });
  try {
    assert.equal((await post('/api/jobs', { jobId, snapshot: original })).status, 200);
    const operation = (name: string, input: object) => post(`/api/operations/${name}`, { input: { jobId, ...input }, actor: { kind: 'person' } });
    assert.equal((await operation('estimate.accept', { requestId: 'accept-app', estimateRevision: 1 })).status, 200);
    for (const updated of [
      setQuantity(draft, 'exterior-doors', 3),
      setManualCost(draft, 'materials', 500),
      { ...draft, lines: draft.lines.slice(1) },
      { ...draft, lines: draft.lines.map((line) => ({ ...line, unitCostCents: line.unitCostCents! + 1 })) },
      { ...draft, categories: categories.map((category) => ({ ...category, code: '' })) },
      { ...draft, categories: [...categories].reverse() },
      { ...draft, items: items.map((item) => ({ ...item, code: '' })) },
      { ...draft, items: [...items].reverse() },
      { ...draft, items: [...items, { ...items[0]!, itemId: 'alternate' }], lines: draft.lines.map((line, index) => index === 0 ? { ...line, itemId: 'alternate' } : line) },
      {
        ...draft,
        categories: categories.map((category) => category.categoryId === 'rough-carpentry' ? { ...category, categoryId: 'rough' } : category),
        items: items.map((item) => item.categoryId === 'rough-carpentry' ? { ...item, categoryId: 'rough' } : item),
        lines: draft.lines.map((line) => line.categoryId === 'rough-carpentry' ? { ...line, categoryId: 'rough' } : line),
      },
      {
        ...draft,
        items: items.map((item) => item.itemId === 'framing' ? { ...item, itemId: 'framing-2' } : item),
        lines: draft.lines.map((line) => line.itemId === 'framing' ? { ...line, itemId: 'framing-2' } : line),
      },
      {
        ...draft,
        items: items.map((item) => item.itemId === 'framing' ? { ...item, categoryId: 'flooring' } : item),
        lines: draft.lines.map((line) => line.itemId === 'framing' ? { ...line, categoryId: 'flooring' } : line),
      },
    ]) {
      const response = await sync('locked-edit', updated);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'estimate_locked');
    }
    assert.equal(store.readJob(jobId)?.revision, 1);
    const renamed = {
      ...draft,
      categories: categories.map((category) => category.categoryId === 'rough-carpentry' ? { ...category, name: 'Carpentry' } : category),
      items: items.map((item) => item.itemId === 'framing' ? { ...item, name: 'Frame' } : item),
      lines: draft.lines.map((line) => line.lineId === 'materials' ? { ...line, name: 'Framing materials' } : line),
    };
    assert.equal((await sync('rename-app', renamed)).status, 200);
    assert.equal(store.readRevision(jobId, 1)?.snapshot.draft?.lines[0]?.name, 'Materials');
    assert.equal(store.readRevision(jobId, 2)?.snapshot.draft?.lines[0]?.name, 'Framing materials');
    assert.equal(store.readRevision(jobId, 2)?.snapshot.draft?.categories?.[0]?.name, 'Carpentry');
    assert.equal(store.readRevision(jobId, 2)?.snapshot.draft?.items?.[0]?.name, 'Frame');
    assert.equal(store.readRevision(jobId, 2)?.entry?.actor?.kind, 'person');
    assert.equal((await operation('estimate.unlock', { requestId: 'unlock-app', baseRevision: 1, reason: 'Synthetic edit' })).status, 200);
    assert.equal((await sync('edit-app', setQuantity(renamed, 'exterior-doors', 3), 2)).status, 200);
    for (const field of ['lineId', 'categoryId'] as const) {
      const updated = {
        ...renamed,
        categories: field === 'categoryId' ? renamed.categories.map((category, index) => index === 0 ? { ...category, categoryId: 'change-orders' } : category) : renamed.categories,
        items: field === 'categoryId' ? renamed.items.map((item, index) => index === 0 ? { ...item, categoryId: 'change-orders' } : item) : renamed.items,
        lines: renamed.lines.map((line, index) => index === 0 ? { ...line, [field]: 'change-orders' } : line),
      };
      assert.equal((await sync(`reserve-${field}`, updated, store.readJob(jobId)!.revision)).status, 200);
      const refused = await operation('estimate.accept', { requestId: 'reject-reserved' });
      assert.equal(refused.status, 422);
      assert.equal((await refused.json()).error.code, 'estimate_reserved_id');
    }
    assert.equal((await sync('restore-ids', setQuantity(renamed, 'exterior-doors', 3), 5)).status, 200);
    assert.equal((await operation('estimate.accept', { requestId: 'reaccept-app', estimateRevision: 6 })).status, 200);
    const rejected = await sync('locked-again', setQuantity(renamed, 'exterior-doors', 4), 6);
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'estimate_locked');
  } finally {
    server.close();
    await once(server, 'close');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a foreign origin is refused before the temp store changes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'local_api_failed';
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: message }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  try {
    const refused = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://example.invalid' },
      body: JSON.stringify({ jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(refused.status, 403);
    assert.equal(store.readJob('SYN-JOB-1'), null);
    const invalid = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'bad id', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(store.readJob('SYN-JOB-1'), null);
    const created = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') }),
    });
    assert.equal(created.status, 200);
    assert.equal(store.readJob('SYN-JOB-1')?.snapshot.customerName, 'Synthetic Customer');
    const uploaded = await fetch(`http://127.0.0.1:${port}/api/jobs/SYN-JOB-1/documents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        document: {
          id: 'doc-plan',
          name: 'synthetic.html',
          mediaType: 'text/html',
          byteLength: 5,
          sha256: 'abc',
        },
        bytesBase64: Buffer.from('<b>x</b>').toString('base64'),
      }),
    });
    assert.equal(uploaded.status, 200);
    const downloaded = await fetch(`http://127.0.0.1:${port}/api/jobs/SYN-JOB-1/documents/doc-plan`);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff');
    assert.match(downloaded.headers.get('content-disposition') ?? '', /^attachment/);
    assert.equal(await downloaded.text(), '<b>x</b>');
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the operations route runs the catalog with a named actor, and the app routes record a person', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    const catalog = await (await fetch(`${base}/api/operations`)).json() as { operations: Array<{ name: string; http: string[] }> };
    assert.equal(catalog.operations.find((item) => item.name === 'job.read')?.http.includes('GET /api/jobs/:jobId'), true);
    const noActor = await post('/api/operations/job.read', { input: { jobId: 'SYN-JOB-1' } });
    assert.equal(noActor.status, 400);
    const unknownOperation = await post('/api/operations/job.delete', { input: {}, actor: { kind: 'agent' } });
    assert.equal(unknownOperation.status, 404);
    const created = await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') });
    assert.equal(created.status, 200);
    const badSnapshot = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-bad', baseRevision: 1, snapshot: { ...snapshot('Synthetic Customer'), documents: 'none' } });
    assert.equal(badSnapshot.status, 400);
    assert.equal(((await badSnapshot.json()) as { error: string }).error, 'invalid_snapshot');
    const saved = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-person', baseRevision: 1, snapshot: snapshot('Synthetic Customer Two') });
    assert.equal(saved.status, 200);
    const missingBase = await post('/api/operations/job.update_details', { input: { jobId: 'SYN-JOB-1', requestId: 'req-1', customerName: 'x' }, actor: { kind: 'agent' } });
    assert.equal(missingBase.status, 428);
    const stale = await post('/api/operations/job.update_details', { input: { jobId: 'SYN-JOB-1', baseRevision: 1, requestId: 'req-1', customerName: 'x' }, actor: { kind: 'agent' } });
    assert.equal(stale.status, 409);
    const read = await post('/api/operations/job.read', { input: { jobId: 'SYN-JOB-1' }, actor: { kind: 'agent', label: 'Synthetic agent' } });
    assert.equal(read.status, 200);
    const answer = await read.json() as { ok: boolean; result: { revision: number; createdBy: { kind: string }; history: Array<{ actor: { kind: string }; operation: string }> } };
    assert.equal(answer.ok, true);
    assert.equal(answer.result.revision, 2);
    assert.deepEqual(answer.result.createdBy, { kind: 'person' });
    assert.deepEqual(answer.result.history.map((entry) => [entry.actor.kind, entry.operation]), [['person', 'app.sync_snapshot']]);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the app routes share the operation rules and keep the shapes the app reads', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    // Create: the same create replays with 200; a different create for an existing job is job_exists with the saved job.
    const first = await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') });
    assert.equal(first.status, 200);
    assert.equal(first.body.created, true);
    const again = await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') });
    assert.equal(again.status, 200);
    assert.equal(again.body.created, false);
    const different = await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Someone Else') });
    assert.equal(different.status, 409);
    assert.equal(different.body.error, 'job_exists');
    assert.equal((different.body.snapshot as JobSnapshot).customerName, 'Synthetic Customer');
    assert.equal(different.body.revision, 1);
    const unknownField = await post('/api/jobs', { jobId: 'SYN-JOB-2', snapshot: { ...snapshot('x'), jobId: 'SYN-JOB-2', extra: true } });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.body.error, 'invalid_snapshot');
    assert.equal(store.readJob('SYN-JOB-2'), null);

    // Sync: a missing base revision is a precondition failure; a malformed one is refused.
    const missingBase = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-1', snapshot: snapshot('Synthetic Customer Two') });
    assert.equal(missingBase.status, 428);
    assert.equal(missingBase.body.error, 'base_revision_required');
    const textBase = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-1', baseRevision: '1', snapshot: snapshot('Synthetic Customer Two') });
    assert.equal(textBase.status, 400);
    // A listed document must already be stored; a stale base is reported as a conflict first.
    const unstored = { ...snapshot('Synthetic Customer'), documents: [{ id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: 'a'.repeat(64) }] };
    const refusedDoc = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-2', baseRevision: 1, snapshot: unstored });
    assert.equal(refusedDoc.status, 400);
    assert.equal(refusedDoc.body.error, 'invalid_snapshot');
    const staleDoc = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-3', baseRevision: 9, snapshot: unstored });
    assert.equal(staleDoc.status, 409);
    assert.equal(staleDoc.body.status, 'conflict');

    // Documents: the job must exist, base64 is strict, and a stored ID never takes different bytes.
    const plan = { id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: '' };
    assert.equal((await post('/api/jobs/NO-JOB/documents', { document: plan, bytesBase64: Buffer.from('plan').toString('base64') })).status, 404);
    const badBase64 = await post('/api/jobs/SYN-JOB-1/documents', { document: plan, bytesBase64: 'cGxh bg==' });
    assert.equal(badBase64.status, 400);
    assert.equal(badBase64.body.error, 'invalid_input');
    const uploaded = await post('/api/jobs/SYN-JOB-1/documents', { document: plan, bytesBase64: Buffer.from('plan').toString('base64') });
    assert.equal(uploaded.status, 200);
    const storedPlan = uploaded.body.document as { sha256: string; byteLength: number };
    assert.equal((await post('/api/jobs/SYN-JOB-1/documents', { document: plan, bytesBase64: Buffer.from('plan').toString('base64') })).status, 200);
    const overwrite = await post('/api/jobs/SYN-JOB-1/documents', { document: plan, bytesBase64: Buffer.from('other').toString('base64') });
    assert.equal(overwrite.status, 409);
    assert.equal(overwrite.body.error, 'document_id_exists');
    // Once stored, the document can be listed.
    const listed = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-4', baseRevision: 1, snapshot: { ...snapshot('Synthetic Customer'), documents: [{ ...plan, ...storedPlan }] } });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.revision, 2);

    // An 8 MB attachment fits the operations route; a body over the limit gets a structured 413, not a dropped connection.
    const big = Buffer.alloc(8 * 1024 * 1024, 3);
    const attached = await post('/api/operations/document.attach', {
      input: { jobId: 'SYN-JOB-1', baseRevision: 2, requestId: 'req-big', name: 'big.bin', bytesBase64: big.toString('base64') },
      actor: { kind: 'agent' },
    });
    assert.equal(attached.status, 200, JSON.stringify(attached.body).slice(0, 200));
    const tooBig = await post('/api/operations/document.attach', {
      input: { jobId: 'SYN-JOB-1', baseRevision: 3, requestId: 'req-too-big', name: 'big.bin', bytesBase64: Buffer.alloc(9 * 1024 * 1024, 3).toString('base64') },
      actor: { kind: 'agent' },
    });
    assert.equal(tooBig.status, 413);
    assert.deepEqual((tooBig.body.error as { code: string }).code, 'payload_too_large');
    assert.equal(tooBig.body.ok, false);
    const tooBigDraft = await post('/api/jobs/SYN-JOB-1/draft', `{"opId":"op-big","baseRevision":3,"snapshot":"${'x'.repeat(1_100_000)}"}`);
    assert.equal(tooBigDraft.status, 413);
    assert.equal(tooBigDraft.body.error, 'payload_too_large');
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 3);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an app sync op ID reused with another base revision or actor is refused like a catalog requestId', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-retry-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') })).status, 200);
    const renamed = snapshot('Synthetic Customer Two');
    const first = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-same', baseRevision: 1, snapshot: renamed });
    assert.equal(first.status, 200);
    assert.equal(first.body.revision, 2);
    // The same op ID, snapshot and base is a replay of the saved write.
    const replay = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-same', baseRevision: 1, snapshot: renamed });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.revision, 2);
    // The same op ID and snapshot on another base is a different request: refused, nothing saved.
    const otherBase = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-same', baseRevision: 2, snapshot: renamed });
    assert.equal(otherBase.status, 409);
    assert.equal(otherBase.body.status, 'rejected');
    assert.equal(otherBase.body.reason, 'op_id_content_mismatch');
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 2);
    const unknownJob = await post('/api/jobs/NO-JOB/draft', { opId: 'op-none', baseRevision: 1, snapshot: { ...renamed, jobId: 'NO-JOB' } });
    assert.equal(unknownJob.status, 404);
    assert.equal(unknownJob.body.reason, 'unknown_job');

    // The app routes always record a person, so a different actor is checked at the store, where the key is built.
    const meta = (label: string) => ({ actor: { kind: 'agent' as const, label }, operation: 'test', at: '2026-01-02T03:04:05.000Z' });
    const third = snapshot('Synthetic Customer Three');
    assert.equal(store.submit('SYN-JOB-1', { opId: 'op-actor', baseRevision: 2, snapshot: third }, meta('Agent A')).status, 'accepted');
    const otherActor = store.submit('SYN-JOB-1', { opId: 'op-actor', baseRevision: 2, snapshot: third }, meta('Agent B'));
    assert.equal(otherActor.status, 'rejected');
    assert.equal(store.submit('SYN-JOB-1', { opId: 'op-actor', baseRevision: 2, snapshot: third }, meta('Agent A')).status, 'accepted');
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 3);
  } finally {
    server.close();
    await once(server, 'close');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('document media types are legal headers on upload, a stored illegal one is served as bytes, and a create keeps an older-template estimate', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') })).status, 200);
    const bytesBase64 = Buffer.from('plan').toString('base64');
    for (const mediaType of ['text/plain\r\nx-injected: 1', 'text/plain\n', 'text/plaín', 'text/日本', 'text/plain; charset=utf-8', '']) {
      const upload = await post('/api/jobs/SYN-JOB-1/documents', { document: { id: 'doc-bad', name: 'plan.txt', mediaType, byteLength: 4, sha256: '' }, bytesBase64 });
      assert.equal(upload.status, 400, JSON.stringify(mediaType));
    }
    assert.equal(store.readDocument('SYN-JOB-1', 'doc-bad'), null, 'nothing was stored');

    // A record stored before media types were checked is served as plain bytes instead of failing the response.
    store.putDocument('SYN-JOB-1', { id: 'doc-old', name: 'old.txt', mediaType: 'text/plain\nx-injected: 1', byteLength: 4, sha256: '' }, Buffer.from('plan'));
    const download = await fetch(`${base}/api/jobs/SYN-JOB-1/documents/doc-old`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.equal(download.headers.get('x-injected'), null);
    assert.equal(Buffer.from(await download.arrayBuffer()).toString(), 'plan');

    // A job re-created after the API lost its data keeps the estimate it carries, even one from an older template.
    const legacy = legacyEstimateForTest(deriveDraft(templateOnDisk, 'SYN-JOB-LOST'));
    const lines = legacy.lines.slice(0, -1).map((line, index) => ({
      ...line,
      quantity: line.quantity ?? 1,
      ...(index === 0 ? { unitCostCents: line.unitCostCents + 99, markupBps: line.markupBps + 50, note: 'Older template note' } : {}),
    }));
    const lost: JobSnapshot = {
      ...snapshot('Synthetic Customer'),
      jobId: 'SYN-JOB-LOST',
      draft: { jobId: 'SYN-JOB-LOST', templateId: templateOnDisk.id, templateName: 'Older template name', taxApplied: false, lines },
    };
    const recreated = await post('/api/jobs', { jobId: 'SYN-JOB-LOST', snapshot: lost });
    assert.equal(recreated.status, 200, JSON.stringify(recreated.body));
    const upgraded = readEstimateSnapshot(lost);
    assert.deepEqual(store.readJob('SYN-JOB-LOST')?.snapshot.draft, upgraded.draft);
    // Its next sync is checked against that saved estimate.
    const synced = await post('/api/jobs/SYN-JOB-LOST/draft', { opId: 'op-phone', baseRevision: 1, snapshot: { ...upgraded, customerPhone: '555-0100' } });
    assert.equal(synced.status, 200);

    // A sync cannot remove a saved estimate: draft null over a saved draft is refused and nothing changes.
    const removed = await post('/api/jobs/SYN-JOB-LOST/draft', { opId: 'op-remove', baseRevision: 2, snapshot: { ...lost, customerPhone: '555-0100', draft: null } });
    assert.equal(removed.status, 400, JSON.stringify(removed.body));
    assert.equal(removed.body.error, 'invalid_snapshot');
    assert.match(String(removed.body.reason), /cannot remove the saved estimate/);
    assert.equal(store.readJob('SYN-JOB-LOST')?.revision, 2);
    assert.deepEqual(store.readJob('SYN-JOB-LOST')?.snapshot.draft, upgraded.draft);

    // The customer name and site address may be cleared after the estimate is started (job.update_details and the
    // sync write allow it), so re-creating such a job carries its estimate rather than answering details_required.
    const cleared: JobSnapshot = { ...lost, jobId: 'SYN-JOB-LOST-CLEARED', customerName: '', siteLabel: '', draft: { ...lost.draft!, jobId: 'SYN-JOB-LOST-CLEARED' } };
    const recreatedCleared = await post('/api/jobs', { jobId: 'SYN-JOB-LOST-CLEARED', snapshot: cleared });
    assert.equal(recreatedCleared.status, 200, JSON.stringify(recreatedCleared.body));
    assert.deepEqual(store.readJob('SYN-JOB-LOST-CLEARED')?.snapshot, readEstimateSnapshot(cleared));
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const caller of ['app upload', 'document.attach'] as const) {
  test(`${caller} answers the retryable busy refusal after bounded byte rename attempts when stage discard also fails`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'projects-attachment-stage-'));
    const store = createJobStore(directory);
    const job = snapshot('Synthetic Customer');
    const jobId = job.jobId;
    store.createJob(jobId, job);
    const oldBytes = Buffer.from('original synthetic attachment');
    store.putDocument(jobId, { id: 'old', name: 'old.txt', mediaType: 'text/plain', byteLength: 0, sha256: '' }, oldBytes);
    const folder = join(directory, 'documents', jobId);
    const oldMetadata = readFileSync(join(folder, 'old.json'));
    const oldJob = readFileSync(join(directory, 'jobs.json'));
    const destination = join(folder, 'new');
    const publication = Object.assign(new Error('byte rename blocked'), { code: 'EBUSY', syscall: 'rename' });
    const cleanup = Object.assign(new Error('stage discard blocked'), { code: 'EPERM', syscall: 'rm' });
    const rename = fs.renameSync;
    const discard = fs.rmSync;
    let stage: fs.PathLike | undefined;
    let blocked = true;
    let attempts = 0;
    let discards = 0;
    let reachedListener: unknown;
    const publishMock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === destination) {
        attempts += 1;
        if (blocked) {
          assert.match(basename(String(from)), /^\.staging-/);
          stage = from;
          throw publication;
        }
      }
      rename(from, to);
    });
    const discardMock = t.mock.method(fs, 'rmSync', (target: fs.PathLike, options?: fs.RmOptions) => {
      if (blocked && target === stage) {
        discards += 1;
        throw cleanup;
      }
      discard(target, options);
    });
    syncBuiltinESMExports();
    const server = createServer((request, response) => {
      handleApi(store, request, response).catch((error: unknown) => {
        reachedListener = error;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
      });
    });
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      discardMock.mock.restore();
      publishMock.mock.restore();
      syncBuiltinESMExports();
      rmSync(directory, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const newBytes = Buffer.from('new synthetic attachment');
    const bytesBase64 = newBytes.toString('base64');
    const document = { id: 'new', name: 'new.txt', mediaType: 'text/plain' };
    const path = caller === 'app upload' ? `/api/jobs/${jobId}/documents` : '/api/operations/document.attach';
    const body = caller === 'app upload' ? { document, bytesBase64 } : {
      input: { jobId, documentId: document.id, name: document.name, mediaType: document.mediaType, baseRevision: 1, requestId: 'same-attach', bytesBase64 },
      actor: { kind: 'agent' },
    };
    const post = () => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    // Every bounded attempt meets the sharing violation and the stage's removal also fails: the answer is still the
    // publication's own retryable refusal, not the cleanup error. (The kept cause is asserted in attachment-stage.test.)
    const failed = await post();
    assert.equal(failed.status, 423);
    const refusal = await failed.json() as { error: unknown; code?: string; reason?: string; ok?: boolean };
    if (caller === 'app upload') {
      assert.deepEqual([refusal.error, refusal.code], ['attachment_publication_busy', 'attachment_publication_busy']);
      assert.match(refusal.reason ?? '', /Nothing was saved\. Send the same request again/);
    } else {
      assert.equal(refusal.ok, false);
      assert.deepEqual(refusal.error, {
        code: 'attachment_publication_busy',
        message: (refusal.error as { message: string }).message,
        details: { documentId: 'new' },
      });
    }
    assert.equal(reachedListener, undefined);
    assert.equal(attempts, 5);
    assert.equal(discards, 1);
    assert.ok(stage && existsSync(stage));
    assert.equal(existsSync(destination), false);
    assert.equal(existsSync(`${destination}.json`), false);
    assert.deepEqual(readFileSync(join(directory, 'jobs.json')), oldJob);

    blocked = false;
    const recovered = await post();
    assert.equal(recovered.status, 200);
    const accepted = await recovered.json() as { document?: { id: string }; result?: { revision: number; replayed: boolean } };
    const repeated = await post();
    assert.equal(repeated.status, 200);
    const replay = await repeated.json() as typeof accepted;
    if (caller === 'app upload') {
      assert.equal(accepted.document?.id, document.id);
      assert.deepEqual(replay.document, accepted.document);
      assert.deepEqual(readFileSync(join(directory, 'jobs.json')), oldJob);
    } else {
      assert.equal(accepted.result?.revision, 2);
      assert.equal(accepted.result?.replayed, false);
      assert.equal(replay.result?.replayed, true);
      assert.equal(replay.result?.revision, 2);
      assert.equal(store.readJob(jobId)?.revision, 2);
    }
    assert.equal(attempts, 6);
    assert.deepEqual(readFileSync(destination), newBytes);
    assert.deepEqual(readFileSync(join(folder, 'old')), oldBytes);
    assert.deepEqual(readFileSync(join(folder, 'old.json')), oldMetadata);
    assert.ok(existsSync(stage));
  });
}

test('an app sync and upload keep a stored document\'s name and media type, and a malformed operation name is a 400', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') })).status, 200);
    const bytesBase64 = Buffer.from('plan').toString('base64');
    for (const name of ['', '   ']) {
      const unnamed = await post('/api/jobs/SYN-JOB-1/documents', { document: { id: 'doc-unnamed', name, mediaType: 'text/plain', byteLength: 4, sha256: '' }, bytesBase64 });
      assert.equal(unnamed.status, 400, JSON.stringify(name));
    }
    assert.equal(store.readDocument('SYN-JOB-1', 'doc-unnamed'), null, 'nothing was stored');

    const upload = await post('/api/jobs/SYN-JOB-1/documents', { document: { id: 'doc-plan', name: 'plan.txt', mediaType: 'text/plain', byteLength: 4, sha256: '' }, bytesBase64 });
    assert.equal(upload.status, 200, JSON.stringify(upload.body));
    const stored = upload.body.document as { id: string; name: string; mediaType: string; byteLength: number; sha256: string };
    const listing = (document: typeof stored) => ({ ...snapshot('Synthetic Customer'), documents: [document] });

    // The same bytes and hash under another name or an illegal media type are refused, and nothing is saved.
    const changes: Array<[string, typeof stored]> = [
      ['renamed', { ...stored, name: 'other.pdf' }],
      ['retyped', { ...stored, mediaType: 'application/pdf' }],
      ['illegal type', { ...stored, mediaType: 'text/html\r\nx: 1' }],
      ['unnamed', { ...stored, name: '' }],
      ['blank name', { ...stored, name: '   ' }],
    ];
    for (const [label, document] of changes) {
      const refused = await post('/api/jobs/SYN-JOB-1/draft', { opId: `op-${label.replace(' ', '-')}`, baseRevision: 1, snapshot: listing(document) });
      assert.equal(refused.status, 400, label);
      assert.equal(refused.body.error, 'invalid_snapshot', label);
    }
    assert.equal(store.readJob('SYN-JOB-1')?.revision, 1);

    // The stored record itself is accepted, and kept on the next sync.
    const listed = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-list', baseRevision: 1, snapshot: listing(stored) });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const kept = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-keep', baseRevision: 2, snapshot: { ...listing(stored), customerPhone: '555-0100' } });
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const renamedLater = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-rename-later', baseRevision: 3, snapshot: listing({ ...stored, name: 'other.pdf' }) });
    assert.equal(renamedLater.status, 400);
    assert.deepEqual(store.readJob('SYN-JOB-1')?.snapshot.documents, [stored]);

    const malformed = await fetch(`${base}/api/operations/job.read%E0%A4%A`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(malformed.status, 400);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("keeping this tab's copy without an estimate syncs on the real draft route and keeps the saved estimate", async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  try {
    // Both tabs synced revision 1 with no estimate. The other tab saved an estimate with a quantity and a manual amount.
    assert.equal((await post('/api/jobs', { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') })).status, 200);
    const estimate = setManualCost(setQuantity(deriveDraft(templateOnDisk, 'SYN-JOB-1'), 'materials', 12), 'exterior-doors', 4321);
    const otherTab: JobSnapshot = { ...snapshot('Synthetic Customer'), draft: estimate };
    assert.equal((await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-other-tab', baseRevision: 1, snapshot: otherTab })).status, 200);

    // This tab saved a details edit from its older, draft-less copy and met the other tab's copy. It keeps its own.
    const mine: JobSnapshot = { ...snapshot('This Tab Customer'), draft: null };
    const record: LocalRecord = {
      snapshot: mine,
      baseRevision: 1,
      pending: { opId: 'op-this-tab', snapshot: mine, submitted: false },
      conflict: null,
      tabNotice: { localRevision: 6, baseRevision: 2, snapshot: otherTab },
      saveState: 'local',
      documentSync: {},
      documentLocal: {},
      pinnedPreview: null,
      localRevision: 5,
      stored: false,
      browserSaveError: false,
    };
    const kept = keepTabCopy(record);
    assert.equal(kept.baseRevision, 2);
    const synced = await post('/api/jobs/SYN-JOB-1/draft', { opId: kept.pending!.opId, baseRevision: kept.baseRevision, snapshot: kept.pending!.snapshot });
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const saved = store.readJob('SYN-JOB-1')!;
    assert.equal(saved.revision, 3);
    assert.equal(saved.snapshot.customerName, 'This Tab Customer');
    const lines = saved.snapshot.draft?.lines ?? [];
    assert.equal(lines.find((line) => line.lineId === 'materials')?.quantityThousandths, 12000);
    const doors = lines.find((line) => line.lineId === 'exterior-doors');
    assert.equal(doors?.manualCostCents, 4321);
    assert.equal(doors?.link, 'overridden');
    assert.deepEqual(saved.snapshot.draft, estimate);

    // Without the carried estimate the same write is still refused: a sync cannot remove a saved estimate.
    const removal = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-removal', baseRevision: 3, snapshot: mine });
    assert.equal(removal.status, 400);
    assert.equal(removal.body.error, 'invalid_snapshot');
    assert.match(String(removal.body.reason), /cannot remove the saved estimate/);
    assert.equal(store.readJob('SYN-JOB-1')!.revision, 3);
  } finally {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('every JSON route refuses a number that is not a plain whole number before parsing, and the saved quantity and revision are unchanged', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-local-api-numbers-'));
  const store = createJobStore(directory);
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch(() => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  // Raw text, as a client could send it: JSON.stringify would never write these spellings.
  const postText = async (path: string, text: string) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const setQuantityText = (requestId: string, quantity: string) =>
    `{"input":{"jobId":"SYN-JOB-1","baseRevision":3,"requestId":"${requestId}","lineId":"materials","quantity":${quantity}},"actor":{"kind":"agent"}}`;
  const savedQuantity = () => wholeUnits(store.readJob('SYN-JOB-1')!.snapshot.draft!.lines.find((line) => line.lineId === 'materials')!.quantityThousandths);
  const message = /must be a whole number from -9007199254740991 to 9007199254740991 written as plain digits/;
  try {
    assert.equal((await postText('/api/jobs', JSON.stringify({ jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') }))).status, 200);
    assert.equal((await postText('/api/operations/estimate.start', '{"input":{"jobId":"SYN-JOB-1","baseRevision":1,"requestId":"start"},"actor":{"kind":"agent"}}')).status, 200);
    const seven = await postText('/api/operations/estimate.set_quantity', setQuantityText('q7', '7').replace('"baseRevision":3', '"baseRevision":2'));
    assert.equal(seven.status, 200);
    assert.equal(savedQuantity(), 7);
    assert.equal(store.readJob('SYN-JOB-1')!.revision, 3);
    const savedText = JSON.stringify(store.readJob('SYN-JOB-1')!.snapshot);
    assert.equal(savedText.split('"quantityThousandths":7000').length, 2, 'the saved snapshot has one quantity of 7');

    // Underflow, fractions that round to a whole number, fractions over the safe range, and 1.0 / 1e3 as the flags refuse them.
    const refused = ['1e-400', '2.0000000000000001', '0.99999999999999999999', '9007199254740991.4', '1.0', '1e3', '7.0', '1e400'];
    for (const literal of refused) {
      // POST /api/operations/<name>: the catalog's answer shape.
      const operation = await postText('/api/operations/estimate.set_quantity', setQuantityText(`raw-${literal}`, literal));
      assert.equal(operation.status, 400, literal);
      assert.equal(operation.body.ok, false);
      assert.equal((operation.body.error as { code: string }).code, 'invalid_input');
      assert.match((operation.body.error as { message: string }).message, message);

      // POST /api/jobs/:jobId/draft: the saved snapshot with the quantity of 7 spelled another way.
      const sync = await postText('/api/jobs/SYN-JOB-1/draft', `{"opId":"op-raw","baseRevision":3,"snapshot":${savedText.replace('"quantityThousandths":7000', `"quantityThousandths":${literal}`)}}`);
      assert.equal(sync.status, 400, literal);
      assert.equal(sync.body.error, 'invalid_input');
      assert.match(sync.body.reason as string, message);

      // POST /api/jobs: a first sync carrying the same estimate.
      const createText = savedText.replace('"quantityThousandths":7000', `"quantityThousandths":${literal}`).replaceAll('SYN-JOB-1', 'SYN-JOB-2');
      const create = await postText('/api/jobs', `{"jobId":"SYN-JOB-2","snapshot":${createText}}`);
      assert.equal(create.status, 400, literal);
      assert.equal(create.body.error, 'invalid_input');
      assert.equal(store.readJob('SYN-JOB-2'), null);
    }
    // A number in any field is checked, such as the sync's baseRevision.
    const spelledBase = await postText('/api/jobs/SYN-JOB-1/draft', `{"opId":"op-raw-base","baseRevision":3.0,"snapshot":${savedText}}`);
    assert.equal(spelledBase.status, 400);
    assert.equal(spelledBase.body.error, 'invalid_input');

    // The same requestId with 7 spelled differently is refused before parsing, never replayed; with 7 itself it replays.
    for (const spelling of ['7.0', '7.0000000000000001', '7e0']) {
      const reused = await postText('/api/operations/estimate.set_quantity', setQuantityText('q7', spelling).replace('"baseRevision":3', '"baseRevision":2'));
      assert.equal(reused.status, 400, spelling);
      assert.equal((reused.body.error as { code: string }).code, 'invalid_input');
      assert.equal('result' in reused.body, false);
    }
    const replayed = await postText('/api/operations/estimate.set_quantity', setQuantityText('q7', '7').replace('"baseRevision":3', '"baseRevision":2'));
    assert.equal(replayed.status, 200);
    assert.equal((replayed.body.result as { replayed: boolean }).replayed, true);

    // Nothing was saved: the quantity is still 7, at revision 3.
    assert.equal(savedQuantity(), 7);
    assert.equal(store.readJob('SYN-JOB-1')!.revision, 3);
  } finally {
    server.close();
    await once(server, 'close');
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the app create and /draft routes answer a held job save with 423 job_save_busy, then the same request saves once', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'projects-app-job-save-'));
  const store = createJobStore(directory);
  const jobsPath = join(directory, 'jobs.json');
  let held: string | null = null;
  let attempts = 0;
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === jobsPath) {
      attempts += 1;
      if (held) throw Object.assign(new Error(`synthetic ${held} replacing ${jobsPath}`), { code: held, syscall: 'rename' });
    }
    rename(from, to);
  });
  syncBuiltinESMExports();
  const server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    stub.mock.restore();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const busy = (answer: { status: number; body: Record<string, unknown> }) => {
    assert.equal(answer.status, 423);
    assert.deepEqual([answer.body.error, answer.body.code], ['job_save_busy', 'job_save_busy']);
    assert.match(String(answer.body.reason), /not committed.*Send the same request again/);
    assert.equal(String(answer.body.reason).includes(directory), false, 'no local path is exposed');
  };
  const create = { jobId: 'SYN-JOB-1', snapshot: snapshot('Synthetic Customer') };

  // Create: held on every attempt, nothing is created; then the same create saves once and repeats.
  held = 'EPERM';
  busy(await post('/api/jobs', create));
  assert.equal(attempts, 5);
  assert.equal(store.readJob('SYN-JOB-1'), null);
  held = null;
  const created = await post('/api/jobs', create);
  assert.deepEqual([created.status, created.body.created, created.body.revision], [200, true, 1]);
  const repeated = await post('/api/jobs', create);
  assert.deepEqual([repeated.status, repeated.body.created], [200, false]);

  // Sync: held on every attempt, jobs.json and the revision stay; then the same opId saves once and replays.
  const before = readFileSync(jobsPath);
  const draft = { opId: 'op-held', baseRevision: 1, snapshot: snapshot('Synthetic Customer Two') };
  held = 'EBUSY';
  attempts = 0;
  busy(await post('/api/jobs/SYN-JOB-1/draft', draft));
  assert.equal(attempts, 5);
  assert.deepEqual(readFileSync(jobsPath), before);
  assert.equal(store.readJob('SYN-JOB-1')?.revision, 1);
  held = null;
  const saved = await post('/api/jobs/SYN-JOB-1/draft', draft);
  assert.deepEqual([saved.status, saved.body.status, saved.body.revision], [200, 'accepted', 2]);
  const replay = await post('/api/jobs/SYN-JOB-1/draft', draft);
  assert.deepEqual([replay.status, replay.body.revision], [200, 2]);
  assert.equal(store.readJob('SYN-JOB-1')?.history.length, 1);

  // Another error keeps its own answer after one attempt.
  held = 'EIO';
  attempts = 0;
  const failed = await post('/api/jobs/SYN-JOB-1/draft', { opId: 'op-eio', baseRevision: 2, snapshot: snapshot('Synthetic Customer Three') });
  assert.equal(failed.status, 500);
  assert.match(String(failed.body.error), /synthetic EIO/);
  assert.equal(attempts, 1);
  assert.equal(store.readJob('SYN-JOB-1')?.revision, 2);
});
