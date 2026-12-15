import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { createServer, type ViteDevServer } from 'vite';
import type { EstimateLockStatus } from '../draws/http-transport.ts';
import { removeStatusItem } from '../shell/status.ts';

type Unlock = typeof import('./EstimateUnlockSettings.tsx');
let vite: ViteDevServer;
let settings: Unlock;
let mounted: ReturnType<typeof hookFrame>;
const hooksKey = Symbol.for('projects.estimate-unlock.wiring-test');
const wiringHooks = {
  useState: <T>(initial: T | (() => T)) => mounted.state(initial),
  useRef: <T>(initial: T) => mounted.state(() => ({ current: initial }))[0],
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
};

before(async () => {
  Object.assign(globalThis, { [hooksKey]: wiringHooks });
  const hooks = 'virtual:estimate-unlock-hooks';
  vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent',
    appType: 'custom', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'estimate-unlock-wiring',
      enforce: 'pre',
      resolveId(id) { if (id === hooks) return '\0' + hooks; },
      load(id) {
        if (id === '\0' + hooks) return `export const { useState, useRef, useEffect } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hooksKey))})];`;
      },
      transform(source, id) {
        if (!id.endsWith('EstimateUnlockSettings.tsx')) return;
        return source.replace("from 'react';", `from '${hooks}';`);
      },
    }],
  });
  settings = await vite.ssrLoadModule('/src/ui/EstimateUnlockSettings.tsx') as Unlock;
});

after(async () => {
  removeStatusItem('estimate-unlock');
  delete (globalThis as Record<symbol, unknown>)[hooksKey];
  await vite?.close();
});

function hookFrame() {
  const slots: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  const pending: Array<() => void> = [];
  let cursor = 0;
  return {
    state<T>(initial: T | (() => T)) {
      const index = cursor++;
      if (!(index in slots)) {
        let value = typeof initial === 'function' ? (initial as () => T)() : initial;
        slots[index] = [() => value, (update: T | ((current: T) => T)) => {
          value = typeof update === 'function' ? (update as (current: T) => T)(value) : update;
        }];
      }
      const [get, set] = slots[index] as [() => T, (update: T | ((current: T) => T)) => void];
      return [get(), set] as const;
    },
    effect(effect: () => void | (() => void), deps?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (deps && previous && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) return;
      slots[index] = deps;
      pending.push(() => {
        cleanups.get(index)?.();
        const cleanup = effect();
        if (cleanup) cleanups.set(index, cleanup);
      });
    },
    render<T>(component: () => T) {
      mounted = this;
      cursor = 0;
      const tree = component();
      pending.splice(0).forEach((run) => run());
      return tree;
    },
    unmount() { cleanups.forEach((cleanup) => cleanup()); },
  };
}

function nodesOf(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodesOf);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((value) => nodesOf(value as ReactNode))];
}

const lock: EstimateLockStatus = {
  locked: true, acceptedRevision: 2, drawRevision: 3, contingencyCents: null, history: [], acceptedDraft: null, packet: null,
};

test('Enter in a valid Reason field unlocks nothing; the Unlock estimate button unlocks once', async () => {
  const calls: { url: string; body: { input?: { reason?: string; jobId?: string; baseRevision?: number }; actor?: { kind?: string } } }[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: { replayed: false } });
  };
  const frame = hookFrame();
  let changes = 0;
  const render = () => nodesOf(frame.render(() => settings.EstimateUnlockSettings({
    jobId: 'synthetic-job', lock, onChange: () => { changes += 1; },
  })) as ReactNode);
  try {
    let nodes = render();
    const open = nodes.find((node) => node.type === 'button' && node.props.children === 'Unlock estimate');
    assert.ok(open);
    (open.props.onClick as () => void)();
    nodes = render();
    const reason = nodes.find((node) => node.type === 'input');
    assert.ok(reason);
    assert.equal(reason.props.autoFocus, true);
    const confirm = () => nodes.find((node) => node.type === 'button' && node.props.children === 'Unlock estimate');
    assert.equal(confirm()?.props.disabled, true);
    (reason.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: '   ' } });
    nodes = render();
    assert.equal(confirm()?.props.disabled, true);
    const cancel = nodes.find((node) => node.type === 'button' && node.props.children === 'Cancel');
    assert.ok(cancel);
    (cancel.props.onClick as () => void)();
    nodes = render();
    const opener = confirm();
    assert.ok(opener);
    let focusCount = 0;
    (opener.props.ref as (button: { focus: () => void }) => void)({ focus: () => { focusCount += 1; } });
    assert.equal(focusCount, 1);
    assert.equal(calls.length, 0);
    (opener.props.onClick as () => void)();
    nodes = render();
    const reopened = nodes.find((node) => node.type === 'input');
    assert.ok(reopened);
    assert.equal(reopened.props.value, '');
    (reopened.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: 'Synthetic correction' } });
    nodes = render();
    const input = nodes.find((node) => node.type === 'input');
    const form = nodes.find((node) => node.type === 'form');
    assert.ok(input && form);
    assert.equal(input.props.value, 'Synthetic correction');
    const before = {
      reason: input.props.value,
      form: true,
      calls: calls.length,
      changes,
    };
    let prevented = false;
    const onKeyDown = input.props.onKeyDown as ((event: { key: string; nativeEvent: { isComposing: boolean }; preventDefault: () => void }) => void) | undefined;
    onKeyDown?.({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() { prevented = true; } });
    if (!prevented) (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault() {} });
    await setImmediate();
    nodes = render();
    const afterEnter = nodes.find((node) => node.type === 'input');
    assert.ok(afterEnter);
    assert.deepEqual({
      reason: afterEnter.props.value,
      form: nodes.some((node) => node.type === 'form'),
      calls: calls.length,
      changes,
    }, before);
    const button = nodes.find((node) => node.type === 'button' && node.props.children === 'Unlock estimate');
    assert.ok(button);
    assert.equal(button.props.type, 'button');
    assert.equal(button.props.disabled, false);
    (button.props.onClick as () => void)();
    await setImmediate();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, '/api/operations/estimate.unlock');
    assert.equal(calls[0]?.body.actor?.kind, 'person');
    assert.equal(calls[0]?.body.input?.jobId, 'synthetic-job');
    assert.equal(calls[0]?.body.input?.baseRevision, 3);
    assert.equal(calls[0]?.body.input?.reason, 'Synthetic correction');
    assert.equal(changes, 1);
    nodes = render();
    assert.equal(nodes.some((node) => node.type === 'form'), false);
    assert.equal(nodes.some((node) => node.type === 'input'), false);
  } finally {
    frame.unmount();
    globalThis.fetch = previous;
  }
});
