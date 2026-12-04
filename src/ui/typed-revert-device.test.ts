import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement, useState } from 'react';
import { createServer } from 'vite';
import { deriveDraft, freezeTemplate, setManualCost, setQuantity, type EstimateDraft, type EstimateTemplate } from '../estimate/model.ts';
import { noPendingEstimateEdits, pendingQuantityMessage, prunePendingEdits, quantityFieldAfterTyping, type PendingEstimateEdits } from '../estimate/quantity-input.ts';
import type { LocalRecord } from '../jobs/revision.ts';
import type { DeviceOutcome } from '../offline/device-edits.ts';
import { createJobDeviceActions, type JobWorkspace, type TypedRevertChoice } from '../offline/job-device-edits.ts';

const template = freezeTemplate(JSON.parse(readFileSync(new URL('../estimate/template.json', import.meta.url), 'utf8')) as EstimateTemplate);

/** The real Estimate screen under a paired page's Revert registry, with the Job page's pending text held outside it. */
async function screen(t: TestContext, draft: EstimateDraft, pending: PendingEstimateEdits, options: { amountLocked?: boolean; paired?: boolean; device?: boolean } = {}) {
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  const { document } = window;
  const globals = {
    window, document, localStorage: window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,
    matchMedia: window.matchMedia.bind(window), getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element, Node: window.Node, CSS: window.CSS,
  };
  Object.assign(globalThis, globals);
  const vite = await createServer({
    root: fileURLToPath(new URL('../..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { createRoot } = await import('react-dom/client');
  const { EstimateScreen } = await vite.ssrLoadModule('/src/ui/EstimateScreen.tsx') as typeof import('./EstimateScreen.tsx');
  const { TypedRevertChoices } = await vite.ssrLoadModule('/src/ui/TypedRevertMessage.tsx') as typeof import('./TypedRevertMessage.tsx');
  const { HelperSlotContext } = await vite.ssrLoadModule('/src/shell/HelperPane.tsx') as typeof import('../shell/HelperPane.tsx');
  // The grid portals each cell into its own slot; keep them to find the links a person sees.
  const slots: { querySelectorAll: (selector: string) => ArrayLike<unknown> }[] = [];
  const create = document.createElement.bind(document);
  t.mock.method(document, 'createElement', (tag: string, elementOptions?: ElementCreationOptions) => {
    const node = create(tag, elementOptions);
    if (tag === 'div') slots.push(node);
    return node;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  t.after(async () => {
    await act(async () => root.unmount());
    await vite.close();
    await window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });

  const mounted: TypedRevertChoice[] = [];
  let held = pending;
  let edits = 0;
  // With `device`, the paired desktop page's own adapter takes the links, reading typed text as the Job page commits it.
  const job = syncedWorkspace(draft);
  const device = options.device ? createJobDeviceActions({
    workspace: job.workspace,
    screenOpen: () => true,
    pending: () => held,
    lock: async (_subject, run) => run(),
  }) : null;
  // Each answer a mounted link gives the adapter, in order, so a test can tell when the action has asked the screen.
  const answers: boolean[] = [];
  let answered = () => {};
  const register = (choice: TypedRevertChoice) => {
    mounted.push(choice);
    const unregister = device?.registerRevert({
      ...choice,
      revert: (expected) => {
        const answer = choice.revert(expected);
        answers.push(answer);
        answered();
        return answer;
      },
    });
    return () => {
      mounted.splice(mounted.indexOf(choice), 1);
      unregister?.();
    };
  };
  const pane = document.createElement('div');
  document.body.append(pane);
  let setPending: (recipe: (current: PendingEstimateEdits) => PendingEstimateEdits) => void = () => {};
  let setScreen: (open: boolean) => void = () => {};
  // As on the Job page, the pending text outlives the Estimate screen.
  function Harness() {
    const [shown, setShown] = useState(pending);
    const [screenOpen, setScreenOpen] = useState(true);
    held = shown;
    setPending = setShown;
    setScreen = setScreenOpen;
    return createElement(HelperSlotContext.Provider, { value: { node: pane as unknown as HTMLElement, setOpen: () => {}, visible: true } },
      createElement(TypedRevertChoices.Provider, { value: options.paired === false ? null : register },
        screenOpen && createElement(EstimateScreen, {
          draft, pending: shown, onPendingChange: setShown, documents: [], amountLocked: options.amountLocked,
          // As the Job page does, the screen's change runs now against the draft; a refused one throws and changes nothing.
          onChange: (recipe: (current: EstimateDraft) => EstimateDraft) => { recipe(draft); edits += 1; },
        })));
  }
  await act(async () => root.render(createElement(Harness)));
  const settle = () => act(async () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  await settle();
  return {
    container, settle,
    reverts: () => mounted.map(({ field, lineId, text, applied, message }) => ({ field, lineId, text, applied, message }))
      .sort((x, y) => `${x.field}/${x.lineId}`.localeCompare(`${y.field}/${y.lineId}`)),
    choice: (field: string, lineId: string) => mounted.find((item) => item.field === field && item.lineId === lineId),
    pending: () => held,
    edits: () => edits,
    openAll: async () => {
      const button = [...container.querySelectorAll('button')].find((element) => element.textContent === 'Open all');
      assert.ok(button);
      await act(async () => button.click());
      await settle();
    },
    revertLinks: () => slots.reduce((count, slot) => count + slot.querySelectorAll('.cell-message-revert').length, 0),
    adapter: device?.adapter,
    answers,
    /** Queue a change to the Job page's pending text, as the screen's own handlers make it, without rendering it yet. */
    queuePending: (recipe: (current: PendingEstimateEdits) => PendingEstimateEdits) => setPending(recipe),
    /** Leave the Estimate screen, as Back or another screen does, without rendering it yet. */
    leaveScreen: () => setScreen(false),
    /** Come back to the Estimate screen, which mounts it again with its own state fresh. */
    returnToScreen: () => {
      // The left screen's cells went with it; only the new screen's cells are the person's.
      slots.length = 0;
      setScreen(true);
    },
    /** The Job page's copy of the job, and a change to it made while the page reads its stored copy. */
    job,
    /** Focus a cell as a person does, which opens its line in the Helper pane. */
    focus: (label: string) => {
      const input = [container, pane, ...slots].map((root) => root.querySelectorAll(`input[aria-label="${label}"]`)[0]).find(Boolean) as unknown as HTMLInputElement;
      assert.ok(input, `an input labelled ${label}`);
      // The grid draws no rows here, so put the cell in the sheet as the grid would before a person reaches it.
      const slot = input.closest('.cell-slot');
      if (slot && !slot.isConnected) (container.querySelector('.sheet-grid') as unknown as HTMLElement).append(slot as unknown as Node);
      input.focus();
      input.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }) as unknown as Event);
    },
    /** Resolves once a mounted link has answered the adapter. */
    linkAnswered: () => new Promise<void>((resolve) => { answered = resolve; }),
    click: (label: string) => {
      const button = [container, pane, ...slots].flatMap((root) => Array.from(root.querySelectorAll('button') as unknown as ArrayLike<HTMLButtonElement>))
        .find((element) => element.textContent === label && !element.disabled);
      assert.ok(button, `an enabled ${label} button`);
      button.click();
    },
    /** A person's Revert under one line's row. */
    clickRevert: (lineId: string) => {
      const button = [container, ...slots].flatMap((root) => Array.from(root.querySelectorAll('.cell-message-revert') as unknown as ArrayLike<HTMLButtonElement>))
        .find((element) => element.closest(`[data-line-id="${lineId}"]`));
      assert.ok(button, `a Revert under ${lineId}`);
      button.click();
    },
    /** The input a person sees with this label, in the sheet or the Helper pane. */
    input: (label: string) => {
      const found = [container, pane, ...slots].map((root) => root.querySelectorAll(`input[aria-label="${label}"]`)[0]).find(Boolean);
      assert.ok(found, `an input labelled ${label}`);
      return found as unknown as HTMLInputElement;
    },
    /** Text that rows and the pane show, such as a line's message. */
    text: () => [container, pane, ...slots].map((root) => (root as unknown as HTMLElement).textContent ?? '').join(' '),
    window,
  };
}

/** The Job page's copy of a job saved at revision 4, as a paired tab holds it. */
function syncedWorkspace(draft: EstimateDraft) {
  let record: LocalRecord = {
    snapshot: { jobId: draft.jobId, customerName: 'Synthetic customer', customerPhone: '', siteLabel: 'Synthetic site', templateId: draft.templateId, draft, documents: [] },
    baseRevision: 4, pending: null, conflict: null, tabNotice: null, saveState: 'synced', documentSync: {}, documentLocal: {},
    pinnedPreview: null, localRevision: 4, stored: true, browserSaveError: false, writerId: 'tab-a',
  };
  let duringLoad: (() => void) | undefined;
  const workspace: JobWorkspace = {
    jobId: draft.jobId, writerId: 'tab-a', get: () => record, set: () => {}, update: () => {}, commit: async (next) => next,
    load: async () => {
      // The stored copy is read first; the change lands before the page finishes this read.
      const stored = record;
      const change = duringLoad;
      duringLoad = undefined;
      change?.();
      return stored;
    },
    broadcast: () => {}, checking: () => false, setChecking: () => {}, setError: () => {},
  };
  return {
    workspace,
    /** Run `change` once the page has read its stored copy, before it finishes that read. */
    duringLoad: (change: () => void) => { duringLoad = change; },
    /** Another tab's or the API's newer draft reaches the Job page. */
    receiveDraft: (next: EstimateDraft) => { record = { ...record, snapshot: { ...record.snapshot, draft: next } }; },
  };
}

/** A person's keystrokes into an input, through the input event React listens for. */
function typeInto(window: Window, input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  input.focus();
  setter.call(input, text);
  input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
}

function fixture() {
  const draft = setManualCost(deriveDraft(template, 'SYN-TYPED-REVERT'), 'carpet', 27_500);
  const pending: PendingEstimateEdits = {
    ...noPendingEstimateEdits,
    quantityFields: { materials: { text: '12x', error: pendingQuantityMessage(10_000), quantity: 10_000, committed: 10_000 } },
    manualCostFields: { carpet: { text: '290.00', baseline: 27_500 } },
  };
  return { draft, pending };
}

const quantity = { field: 'quantity', lineId: 'materials', text: '12x', applied: '10', message: pendingQuantityMessage(10_000) };
const manual = { field: 'manual_cost', lineId: 'carpet', text: '290.00', applied: 27_500, message: 'Manual cost 290.00 not applied' };

test('a Revert choice exists for a cell only while the Estimate screen shows that cell\'s Revert link', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending);
  // The typed quantity keeps its item open; the manual cost's item is closed, so its line and its link are not shown.
  assert.deepEqual(page.reverts(), [quantity]);
  await page.openAll();
  assert.deepEqual(page.reverts(), [manual, quantity]);
  assert.equal(page.edits(), 0);
});

test('an agent\'s Revert drops only its own cell\'s text, and only while the cell still holds the text it was read with', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending);
  await page.openAll();

  assert.equal(page.choice('quantity', 'materials')!.revert('13x'), false, 'newer text is never discarded');
  await page.settle();
  assert.equal(page.pending().quantityFields.materials?.text, '12x');

  let reverted = false;
  await act(async () => { reverted = page.choice('quantity', 'materials')!.revert('12x'); });
  await page.settle();
  assert.equal(reverted, true);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields, 'the other typed text stays');
  assert.deepEqual(page.reverts(), [manual], 'the link and its choice are gone together');
  assert.equal(page.edits(), 0, 'the draft is not changed');

  await act(async () => { reverted = page.choice('manual_cost', 'carpet')!.revert('290.00'); });
  await page.settle();
  assert.equal(reverted, true);
  assert.deepEqual(page.pending().manualCostFields, {});
  assert.deepEqual(page.reverts(), []);
  assert.equal(page.edits(), 0);
});

test('a locked estimate registers no Revert choice', async (t) => {
  const { draft, pending } = fixture();
  const locked = await screen(t, draft, pending, { amountLocked: true });
  await locked.openAll();
  assert.deepEqual(locked.reverts(), []);
});

test('an unpaired page still shows the person the Revert link, with no agent choice', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { paired: false });
  await page.openAll();
  assert.deepEqual(page.reverts(), []);
  assert.ok(page.revertLinks() >= 2);
});

const changed = { status: 'refused', cause: { code: 'device_state_changed' } };

/** The advertised Revert for one cell, run as the bridge runs a claimed command, with the screen's other updates queued first. */
async function runRevert(page: Awaited<ReturnType<typeof screen>>, field: string, lineId: string, queue: () => void,
  options: { afterAnswer?: () => void; holdRender?: boolean } = {}) {
  const adapter = page.adapter!;
  const scan = (await adapter.scan())!;
  const { reverts } = scan.value as { reverts: { action: string; field: string; lineId: string }[] };
  const offer = reverts.find((item) => item.field === field && item.lineId === lineId);
  assert.ok(offer, `a Revert for ${field} ${lineId} is offered`);
  let applied = 0;
  let running!: Promise<DeviceOutcome>;
  // Inside one act scope React holds every render until the scope ends, so the person's update is queued, not
  // rendered, when the action asks the link: the order in which a later key can reach the page.
  await act(async () => {
    queue();
    const asked = page.linkAnswered();
    running = adapter.run({ requestId: 'synthetic-revert-1', subject: scan.subject, version: scan.version, action: offer.action, token: 'synthetic', expiresAt: Date.now() + 60_000 },
      () => { applied += 1; }, () => true);
    await Promise.race([asked, running]);
    // Anything a person or the page does after the link answered and before React renders its drop.
    options.afterAnswer?.();
    // With nothing rendered before the action's wait ends.
    if (options.holdRender) await running;
  });
  const outcome = await running;
  await page.settle();
  return { outcome, applied, answers: [...page.answers] };
}

function refusedChanged(outcome: DeviceOutcome) {
  return outcome.status === 'refused' ? { status: outcome.status, cause: { code: outcome.cause.code } } : outcome;
}

test('the production Revert drops the observed Quantity and reports success when nothing newer is queued', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {});
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.deepEqual(answers, [true]);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields, 'the other typed text stays');
  assert.equal(page.edits(), 0, 'the saved draft is not changed');
});

test('the production Revert drops the observed Manual cost and reports success when nothing newer is queued', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost', 'carpet', () => {});
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.deepEqual(answers, [true]);
  assert.deepEqual(page.pending().manualCostFields, {});
  assert.equal(page.pending().quantityFields.materials?.text, '12x', 'the other typed text stays');
  assert.equal(page.edits(), 0, 'the saved draft is not changed');
});

test('a person\'s real Quantity keystroke is committed before the production Revert decides, so the action refuses and the text survives', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => typeInto(page.window, page.input('Materials quantity'), '12xy'));
  assert.deepEqual(answers, [], 'a discrete input event renders before the action looks, so the link is no longer the one read');
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.equal(page.pending().quantityFields.materials?.text, '12xy');
});

test('a newer Quantity queued before the production Revert decides survives, and the action does not report applied', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => page.queuePending((current) => ({
    ...current, quantityFields: { ...current.quantityFields, materials: quantityFieldAfterTyping(10_000, '12xy') },
  })));
  assert.deepEqual(answers, [true], 'the link answered for the text it last showed');
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.equal(page.pending().quantityFields.materials?.text, '12xy', 'the newer text survives');
  assert.match(page.pending().quantityFields.materials?.error ?? '', /three decimal places/, 'with its own message');
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields);
  assert.equal(page.edits(), 0);
});

test('a newer Manual cost queued before the production Revert decides survives, and the action does not report applied', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost', 'carpet', () => page.queuePending((current) => ({
    ...current, manualCostFields: { ...current.manualCostFields, carpet: { text: '310.00', baseline: 27_500 } },
  })));
  assert.deepEqual(answers, [true]);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.deepEqual(page.pending().manualCostFields.carpet, { text: '310.00', baseline: 27_500 });
  assert.match(page.text(), /Manual cost 310\.00 not applied/);
  assert.equal(page.pending().quantityFields.materials?.text, '12x', 'other typed text stays');
  assert.equal(page.edits(), 0);
});

test('a Reconnect refusal clicked before the production Revert decides is committed first, so the action refuses and keeps the text and the newer message', async (t) => {
  const draft = setQuantity(setManualCost(deriveDraft(template, 'SYN-TYPED-REVERT'), 'exterior-doors', 100), 'exterior-doors', 20_000_000);
  const pending: PendingEstimateEdits = { ...noPendingEstimateEdits, manualCostFields: { 'exterior-doors': { text: 'abc', baseline: 100 } } };
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  await act(async () => page.focus('Exterior doors quantity'));
  await page.settle();
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost', 'exterior-doors', () => page.click('Reconnect'));
  assert.deepEqual(answers, [], 'the click renders its message before the action looks');
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields, 'the typed text stays');
  assert.match(page.text(), /The calculated cost is outside the range this estimate can store/, 'the newer message stays');
  assert.equal(page.edits(), 0);
});

const notConfirmed = { status: 'outcome_unknown', appliedOnDevice: false };

test('a Revert whose drop has not rendered when its wait ends is unknown, claims no application, and never posts the applied checkpoint', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {}, {
    afterAnswer: () => t.mock.timers.tick(2_001), holdRender: true,
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, notConfirmed);
  assert.equal(applied, 0, 'the applied checkpoint is not posted');
  // The queued drop may still render later, and then it drops only that cell.
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields);
  assert.equal(page.edits(), 0);
});

test('a newer draft that prunes the cell while the page reads its stored copy is not reported as this Revert', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  // Another tab saves a new Materials quantity. The Job page takes its draft and prunes text typed against the old one.
  const newer = setQuantity(draft, 'materials', 12_000);
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => page.job.duringLoad(() => {
    page.job.receiveDraft(newer);
    page.queuePending((current) => prunePendingEdits(current, template, newer));
  }));
  assert.deepEqual(answers, [true], 'the link still showed the text that was read');
  assert.deepEqual(outcome, notConfirmed);
  assert.equal(applied, 0);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields);
});

test('a Manual cost retyped to its applied value after the link answered is the person\'s text, not this Revert', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  await act(async () => page.focus('Carpet quantity'));
  await page.settle();
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost', 'carpet', () => {}, {
    afterAnswer: () => typeInto(page.window, page.input('Carpet manual cost'), '275.00'),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.deepEqual(page.pending().manualCostFields.carpet, { text: '275.00', baseline: 27_500 }, 'the person\'s text stays');
  assert.equal(page.pending().quantityFields.materials?.text, '12x');
  assert.equal(page.edits(), 0);
});

test('a person\'s own Revert click after the link answered leaves this Revert\'s drop first in React\'s order, so it is reported once', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {}, {
    afterAnswer: () => page.click('Revert'),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields);
  assert.equal(page.edits(), 0);
});

test('a later keystroke in the same cell after the link answered keeps the person\'s text, and the action does not report applied', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {}, {
    afterAnswer: () => typeInto(page.window, page.input('Materials quantity'), '12xy'),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.equal(page.pending().quantityFields.materials?.text, '12xy');
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields);
});

test('typing in another cell after the link answered keeps that text, and this Revert still drops its own cell', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  await act(async () => page.focus('Carpet quantity'));
  await page.settle();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {}, {
    afterAnswer: () => typeInto(page.window, page.input('Carpet manual cost'), '300.00'),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields.carpet, { text: '300.00', baseline: 27_500 });
  assert.equal(page.edits(), 0);
});

test('leaving the Estimate screen after the link answered still drops only that cell on the Job page, and reports it once', async (t) => {
  const { draft, pending } = fixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  const { outcome, applied, answers } = await runRevert(page, 'quantity', 'materials', () => {}, {
    afterAnswer: () => page.leaveScreen(),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.deepEqual(page.pending().quantityFields, {});
  assert.deepEqual(page.pending().manualCostFields, pending.manualCostFields, 'the other typed text stays on the Job page');
  assert.equal(page.reverts().length, 0, 'the screen and its links are gone');
  assert.equal(page.edits(), 0);
});

/** A line saved with a $1.00 manual cost whose calculated cost is out of range, so Reconnect is refused. */
function refusedReconnectFixture() {
  const draft = setQuantity(setManualCost(deriveDraft(template, 'SYN-REFUSED-RECONNECT'), 'exterior-doors', 100), 'exterior-doors', 20_000_000);
  const pending: PendingEstimateEdits = { ...noPendingEstimateEdits, quantityFields: { materials: { text: '12x', error: pendingQuantityMessage(10_000), quantity: 10_000, committed: 10_000 } } };
  return { draft, pending };
}
const refusedMessage = 'The calculated cost is outside the range this estimate can store. The line keeps its manual cost.';

test('a refused Reconnect shows a Manual cost Revert with no typed value, and the paired page offers it to an agent', async (t) => {
  const { draft, pending } = refusedReconnectFixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  await act(async () => page.focus('Exterior doors quantity'));
  await page.settle();
  await act(async () => page.click('Reconnect'));
  await page.settle();
  assert.match(page.text(), /The calculated cost is outside the range this estimate can store/);
  const scan = (await page.adapter!.scan())!;
  const { reverts } = scan.value as { reverts: Array<{ action: string; field: string; lineId: string; message: string }> };
  const offer = reverts.find((item) => item.lineId === 'exterior-doors');
  assert.ok(offer, 'the refused Reconnect Revert is offered');
  assert.equal(offer.field, 'manual_cost_refusal');
  assert.equal(offer.message, refusedMessage);
  assert.ok(scan.actions.some(({ action }) => action === offer.action));
});

/** The paired Estimate with the Exterior doors Reconnect refused, as a person leaves it. */
async function refusedReconnectScreen(t: TestContext) {
  const { draft, pending } = refusedReconnectFixture();
  const page = await screen(t, draft, pending, { device: true });
  await page.openAll();
  await act(async () => page.focus('Exterior doors quantity'));
  await page.settle();
  await act(async () => page.click('Reconnect'));
  await page.settle();
  return { page, draft, pending };
}

test('the production refusal Revert clears only that message, keeping the saved manual cost, its Reconnect and other typed text', async (t) => {
  const { page, pending } = await refusedReconnectScreen(t);
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => {});
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, { status: 'applied_on_device' });
  assert.equal(applied, 1);
  assert.doesNotMatch(page.text(), /outside the range this estimate can store/, 'the message is gone from the row and the pane');
  assert.equal(page.input('Exterior doors manual cost').value, '1.00', 'the manual cost stays');
  assert.ok(page.reverts().every(({ lineId }) => lineId !== 'exterior-doors'), 'the Revert link and its choice are gone together');
  assert.deepEqual(page.pending(), pending, 'typed text and its message stay');
  assert.equal(page.edits(), 0, 'the saved draft is not changed');
  // Reconnect is still offered, and refused again by name.
  await act(async () => page.click('Reconnect'));
  await page.settle();
  assert.match(page.text(), /outside the range this estimate can store/);
});

test('a refusal Revert read before the same words were shown again is refused and keeps the newer message', async (t) => {
  const { page } = await refusedReconnectScreen(t);
  const scan = (await page.adapter!.scan())!;
  const { reverts } = scan.value as { reverts: Array<{ action: string; lineId: string; shown?: number }> };
  const offer = reverts.find((item) => item.lineId === 'exterior-doors')!;
  // The person reverts the message and presses Reconnect again: the same words, a new showing.
  await act(async () => page.clickRevert('exterior-doors'));
  await page.settle();
  assert.doesNotMatch(page.text(), /outside the range this estimate can store/);
  await act(async () => page.click('Reconnect'));
  await page.settle();
  const again = (await page.adapter!.scan())!;
  const newer = (again.value as typeof scan.value & { reverts: Array<{ lineId: string; shown?: number }> }).reverts.find((item) => item.lineId === 'exterior-doors')!;
  assert.notEqual(newer.shown, offer.shown, 'a new showing has its own number');
  assert.notEqual(again.version, scan.version);
  let applied = 0;
  const outcome = await page.adapter!.run({ requestId: 'synthetic-refusal-stale', subject: scan.subject, version: scan.version, action: offer.action, token: 'synthetic', expiresAt: Date.now() + 60_000 },
    () => { applied += 1; }, () => true);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.match(page.text(), /outside the range this estimate can store/, 'the newer message stays');
});

test('a Reconnect pressed again after the refusal Revert answered shows a newer message, and the action does not report applied', async (t) => {
  const { page } = await refusedReconnectScreen(t);
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => {}, {
    afterAnswer: () => page.click('Reconnect'),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.match(page.text(), /outside the range this estimate can store/, 'the newer message stays');
});

test('a refusal Revert whose removal has not rendered when its wait ends is unknown and claims nothing', async (t) => {
  const { page } = await refusedReconnectScreen(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => {}, {
    afterAnswer: () => t.mock.timers.tick(2_001), holdRender: true,
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, notConfirmed);
  assert.equal(applied, 0);
  assert.equal(page.edits(), 0);
});

test('leaving the Estimate screen after the refusal Revert answered takes the message with it, so the outcome is unknown', async (t) => {
  const { page, pending } = await refusedReconnectScreen(t);
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => {}, {
    afterAnswer: () => page.leaveScreen(),
  });
  assert.deepEqual(answers, [true]);
  assert.deepEqual(outcome, notConfirmed);
  assert.equal(applied, 0);
  assert.deepEqual(page.pending(), pending, 'typed text stays on the Job page');
  assert.equal(page.edits(), 0);
});

test('a refusal Revert after the person already reverted the message is refused', async (t) => {
  const { page } = await refusedReconnectScreen(t);
  const { outcome, applied, answers } = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => page.clickRevert('exterior-doors'));
  assert.deepEqual(answers, []);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
});

test('a refusal Revert read before the Estimate screen was left and opened again is refused, though the same words show again', async (t) => {
  const { page, pending } = await refusedReconnectScreen(t);
  const scan = (await page.adapter!.scan())!;
  const { reverts } = scan.value as { reverts: Array<{ action: string; lineId: string; shown?: number }> };
  const offer = reverts.find((item) => item.lineId === 'exterior-doors')!;
  // The person goes to another screen and back, then presses Reconnect again: the same words and values, a new showing.
  await act(async () => page.leaveScreen());
  await page.settle();
  await act(async () => page.returnToScreen());
  await page.settle();
  await page.openAll();
  await act(async () => page.focus('Exterior doors quantity'));
  await page.settle();
  await act(async () => page.click('Reconnect'));
  await page.settle();
  assert.match(page.text(), /outside the range this estimate can store/);
  const again = (await page.adapter!.scan())!;
  assert.notEqual(again.version, scan.version, 'the new showing is a new version');
  let applied = 0;
  const outcome = await page.adapter!.run({ requestId: 'synthetic-refusal-remount', subject: scan.subject, version: scan.version, action: offer.action, token: 'synthetic', expiresAt: Date.now() + 60_000 },
    () => { applied += 1; }, () => true);
  assert.deepEqual(refusedChanged(outcome), changed);
  assert.equal(applied, 0);
  assert.match(page.text(), /outside the range this estimate can store/, 'the newer message stays');
  assert.deepEqual(page.pending(), pending);
  assert.equal(page.edits(), 0);

  // A fresh read removes just that showing.
  const fresh = await runRevert(page, 'manual_cost_refusal', 'exterior-doors', () => {});
  assert.deepEqual(fresh.outcome, { status: 'applied_on_device' });
  assert.equal(fresh.applied, 1);
  assert.doesNotMatch(page.text(), /outside the range this estimate can store/);
  assert.equal(page.input('Exterior doors manual cost').value, '1.00', 'the manual cost stays');
  assert.deepEqual(page.pending(), pending, 'typed text stays');
  assert.equal(page.edits(), 0);
});
