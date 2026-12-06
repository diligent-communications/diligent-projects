import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDeviceBridgeClient, type DeviceAdapter } from './device-edits-bridge.ts';
import { seedTestPairing } from './device-pairing-fixture.ts';
import type { DeviceCommand, DeviceOutcome } from './device-edits.ts';

// The page delivers an already computed device outcome (`finish`) again, unchanged, only after a held mailbox
// (423 device_mailbox_busy), a network failure or a server error, while the page is open and within a short budget
// from its claim. It never claims again, runs the adapter again or recomputes the outcome. Synthetic data only.

/**
 * A fake answer: JSON `body`, or `raw` text exactly as delivered, or headers whose body stream then fails
 * (`bodyFails`), or no answer at all (`network`).
 */
type Reply = { status: number; body?: unknown; raw?: string; bodyFails?: boolean } | 'network';
type Sent = { route: string; body: string };

const origin = 'http://127.0.0.1:5199';
const subject = 'schedule/SYN-BRIDGE-1';
const outcome: DeviceOutcome = { status: 'saved', revision: 7 };

function memory() {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
}

/**
 * A page with one mounted adapter. The fake local API offers one command on the first exchange, answers the claim
 * (or loses its answer), and answers each finish from `finishReplies` in order (the last one repeats).
 */
function page(t: TestContext, finishReplies: Reply[], options: { claim?: Reply; onWait?: (client: Client) => void | Promise<void> } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const sent: Sent[] = [];
  let runs = 0;
  let offered = false;
  const command: DeviceCommand = { requestId: 'synthetic-choice', subject: '', version: 'v1', action: 'keep_device_copy', token: 't', expiresAt: Date.now() + 10_000 };
  const adapter: DeviceAdapter = {
    subject,
    scan: async () => ({ subject, version: 'v1', value: {}, actions: [{ action: 'keep_device_copy', label: 'Keep my copy' }] }),
    run: async (_command, applied) => {
      runs += 1;
      applied();
      return outcome;
    },
  };
  const reply = (r: Reply) => {
    if (r === 'network') throw new TypeError('synthetic network failure');
    const headers = { 'content-type': 'application/json' };
    if (r.bodyFails) {
      // The status and headers arrive, then the body stream is cut (an interruption or the request timeout).
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"device_mail'));
          controller.error(new TypeError('synthetic body interruption'));
        },
      });
      return new Response(body, { status: r.status, headers });
    }
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status, headers });
  };
  let finishIndex = 0;
  const storage = memory();
  seedTestPairing(storage);
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).split('/').pop()!;
    const body = String(init?.body);
    sent.push({ route, body });
    if (route === 'exchange') {
      const profileId = (JSON.parse(body) as { profileId: string }).profileId;
      if (!offered) {
        offered = true;
        return reply({ status: 200, body: { command: { ...command, subject: `${profileId}/${subject}` } } });
      }
      return reply({ status: 200, body: { command: null } });
    }
    if (route === 'claim') return reply(options.claim ?? { status: 200, body: { claimed: true } });
    if (route === 'applied' || route === 'close') return reply({ status: 200, body: {} });
    if (route === 'finish') {
      const next = finishReplies[Math.min(finishIndex, finishReplies.length - 1)]!;
      finishIndex += 1;
      return reply(next);
    }
    throw new Error(`unexpected route ${route}`);
  }) as typeof fetch;
  let client: Client;
  const waits: number[] = [];
  client = createDeviceBridgeClient({
    origin, storage, fetcher, adapters: new Map([[subject, adapter]]), lock: async (_s, run) => run(),
    wait: async (ms) => {
      waits.push(ms);
      t.mock.timers.tick(ms);
      await options.onWait?.(client);
    },
  })!;
  assert.ok(client);
  const finishes = () => sent.filter((entry) => entry.route === 'finish');
  return { client: () => client, sent, finishes, runs: () => runs, waits };
}

type Client = NonNullable<ReturnType<typeof createDeviceBridgeClient>>;

async function settle(p: ReturnType<typeof page>) {
  await p.client().tick();
  await p.client().settled();
}

test('a finish refused as device_mailbox_busy, lost to the network or answered 5xx is sent again with the identical body until it lands', async (t) => {
  const p = page(t, [
    { status: 423, body: { error: 'device_mailbox_busy', code: 'device_mailbox_busy', reason: 'held' } },
    'network',
    { status: 503, body: { error: 'synthetic' } },
    { status: 200, body: {} },
  ]);
  await settle(p);
  const finishes = p.finishes();
  assert.equal(finishes.length, 4);
  assert.equal(new Set(finishes.map((entry) => entry.body)).size, 1, 'every delivery carries the identical serialized body');
  const body = JSON.parse(finishes[0]!.body) as { profileId: string; sessionId: string; requestId: string; outcome: DeviceOutcome };
  assert.deepEqual([body.requestId, body.outcome], ['synthetic-choice', outcome]);
  assert.ok(body.profileId && body.sessionId);
  assert.equal(p.sent.filter((entry) => entry.route === 'claim').length, 1, 'claimed once');
  assert.equal(p.runs(), 1, 'the adapter ran once');
  assert.deepEqual(p.waits, [650, 650, 650], 'at the poll cadence');
});

test('any other answer to a finish is final: 400, 404, 409 and a 423 that is not device_mailbox_busy', async (t) => {
  for (const final of [
    { status: 400, body: { error: 'invalid_input' } },
    { status: 404, body: { error: 'unknown_route' } },
    { status: 409, body: { error: 'wrong_session', code: 'wrong_session' } },
    { status: 423, body: { error: 'device_choice_busy', code: 'device_choice_busy' } },
  ]) {
    await t.test(`${final.status} ${final.body.error}`, async (st) => {
      const p = page(st, [final, { status: 200 }]);
      await settle(p);
      assert.equal(p.finishes().length, 1);
      assert.equal(p.runs(), 1);
    });
  }
});

test('retries stop at the attempt limit, at the window from the claim, and when the page closes', async (t) => {
  await t.test('attempt limit', async (st) => {
    const p = page(st, [{ status: 500 }]);
    await settle(p);
    assert.equal(p.finishes().length, 9, 'the first delivery and eight more');
    assert.equal(p.runs(), 1);
  });
  await t.test('window from the claim', async (st) => {
    const p = page(st, [{ status: 500 }], { onWait: () => { st.mock.timers.tick(5_000); } });
    await settle(p);
    // Deliveries at about 0, 5.65, 11.3 and 16.95 s after the claim; the next would be past 20 s.
    assert.equal(p.finishes().length, 4);
  });
  await t.test('page closes', async (st) => {
    const p = page(st, [{ status: 423, body: { code: 'device_mailbox_busy' } }], { onWait: (client) => client.close() });
    await settle(p);
    assert.equal(p.finishes().length, 1, 'no delivery after the page closed');
    assert.ok(p.sent.some((entry) => entry.route === 'close'));
  });
});

test('the page keeps its exchange heartbeat while a finish is being delivered, and starts no second dispatch', async (t) => {
  let exchangesDuringDelivery = 0;
  const p = page(t, [{ status: 503 }, { status: 503 }, { status: 200 }], {
    onWait: async (client) => {
      const before = p.sent.filter((entry) => entry.route === 'exchange').length;
      await client.tick();
      exchangesDuringDelivery += p.sent.filter((entry) => entry.route === 'exchange').length - before;
    },
  });
  await settle(p);
  assert.equal(exchangesDuringDelivery, 2);
  assert.equal(p.sent.filter((entry) => entry.route === 'claim').length, 1);
  assert.equal(p.runs(), 1);
  assert.equal(p.finishes().length, 3);
});

test('a lost claim answer runs nothing and claims nothing again', async (t) => {
  const p = page(t, [{ status: 200 }], { claim: 'network' });
  await settle(p);
  await settle(p);
  assert.equal(p.sent.filter((entry) => entry.route === 'claim').length, 1);
  assert.equal(p.runs(), 0);
  assert.equal(p.finishes().length, 0);
});

test('a 423 whose body is cut after its headers is transport: the identical finish is delivered again, with one claim and one adapter run', async (t) => {
  const p = page(t, [{ status: 423, bodyFails: true }, { status: 200, body: {} }]);
  await settle(p);
  const finishes = p.finishes();
  assert.equal(finishes.length, 2);
  assert.equal(finishes[0]!.body, finishes[1]!.body, 'the identical serialized finish');
  assert.equal(p.sent.filter((entry) => entry.route === 'claim').length, 1, 'claimed once');
  assert.equal(p.runs(), 1, 'the adapter ran once');
  assert.deepEqual(p.waits, [650]);
});

test('a 423 whose body arrived but is malformed, empty or not the mailbox refusal is final', async (t) => {
  for (const [name, final] of [
    ['malformed', { status: 423, raw: '{"error":' }],
    ['empty', { status: 423, raw: '' }],
    ['null', { status: 423, raw: 'null' }],
    ['other code', { status: 423, body: { code: 'device_choice_busy' } }],
  ] as const) {
    await t.test(name, async (st) => {
      const p = page(st, [final, { status: 200 }]);
      await settle(p);
      assert.equal(p.finishes().length, 1);
      assert.equal(p.runs(), 1);
    });
  }
});
