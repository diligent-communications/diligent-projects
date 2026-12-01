import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import React from 'react';
import type { EstimateLockStatus } from '../draws/http-transport.ts';
import type { LocalRecord } from '../jobs/revision.ts';
import { useEstimateLock } from './estimate-lock-read.ts';

test('the open estimate reads its lock after first sync, a successful retry, and reconnect', async (t) => {
  // Run the hook's actual effect when its dependencies change, without mounting the DOM.
  let state: unknown = null;
  let dependencies: readonly unknown[] | undefined;
  let cleanup: (() => void) | void;
  t.mock.method(React, 'useState', () => [state, (next: unknown) => { state = next; }]);
  t.mock.method(React, 'useEffect', (start: () => (() => void) | void, next: readonly unknown[]) => {
    if (dependencies && next.every((value, index) => Object.is(value, dependencies?.[index]))) return;
    cleanup?.();
    dependencies = next;
    cleanup = start();
  });
  const events = new EventTarget();
  Object.defineProperty(globalThis, 'window', { value: events, configurable: true });
  t.after(() => {
    cleanup?.();
    Reflect.deleteProperty(globalThis, 'window');
  });

  const requests: string[] = [];
  let responding = false;
  const unlocked: EstimateLockStatus = {
    locked: false, acceptedRevision: null, drawRevision: null, contingencyCents: null, history: [], acceptedDraft: null, packet: null,
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/operations/estimate.lock_status');
    requests.push(JSON.parse(init.body as string).input.jobId);
    if (!responding) throw new Error('Offline');
    return Response.json({ ok: true, operation: 'estimate.lock_status', result: unlocked });
  });

  const jobId = 'SYN-OFFLINE-ESTIMATE';
  const snapshot: LocalRecord['snapshot'] = {
    jobId, customerName: 'Synthetic Customer', customerPhone: '', siteLabel: '1 Sample Way', templateId: 'synthetic', documents: [],
    draft: { jobId, templateId: 'synthetic', templateName: 'Synthetic', taxApplied: false, lines: [] },
  };
  const offline = { snapshot, baseRevision: null, saveState: 'offline' as const };
  const render = (record: Pick<LocalRecord, 'snapshot' | 'baseRevision' | 'saveState'>) =>
    useEstimateLock(jobId, 'estimate', record, 0);
  assert.equal(render(offline), null);
  assert.deepEqual(requests, [], 'the estimate exists only on this device');

  const created = { ...offline, baseRevision: 1, saveState: 'local' as const };
  render(created);
  await setImmediate();
  assert.deepEqual(requests, [jobId], 'first server revision reads the lock without navigation');
  assert.equal(render(created), null);

  responding = true;
  const synced = { ...created, saveState: 'synced' as const };
  render(synced);
  await setImmediate();
  assert.deepEqual(render(synced), unlocked, 'a retry at the same revision refreshes and makes Accept available');
  assert.deepEqual(requests, [jobId, jobId]);

  events.dispatchEvent(new Event('online'));
  await setImmediate();
  assert.deepEqual(requests, [jobId, jobId, jobId], 'reconnect also refreshes an unchanged record');
  assert.equal(useEstimateLock('SYN-OTHER-JOB', 'settings', synced, 0), null, 'a new job never receives the previous job status');
});
