import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';
import { watchSheetOverlay } from './sheet-overlay.ts';

test('scrolling the desktop content moves the overlay clear of the focused editor', async (t) => {
  const window = new Window({ settings: { enableJavaScriptEvaluation: false } });
  window.happyDOM.setViewport({ width: 1000, height: 900 });
  const { document } = window;
  const globals = { window, CSS: window.CSS, MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver };
  Object.assign(globalThis, globals);
  t.after(async () => {
    await window.close();
    for (const key of Object.keys(globals)) Reflect.deleteProperty(globalThis, key);
  });
  document.body.innerHTML = `
    <div class="app-shell" data-helper-placement="over" style="--helper-chrome-bottom: 68px">
      <div class="app-content"><div class="tabulator-tableholder"><div class="tabulator-row">
        <div class="tabulator-cell tabulator-frozen"><span class="cell-slot" data-row="line" data-column="name"></span></div>
        <div class="tabulator-cell"><input aria-label="Unit" /></div>
      </div></div></div><aside class="helper-pane"></aside>
    </div>`;
  const frame = document.querySelector('div.app-shell')!;
  const pane = document.querySelector<InstanceType<typeof window.HTMLElement>>('aside.helper-pane')!;
  const page = document.querySelector('div.app-content')!;
  const editor = document.querySelector('input')!;
  t.mock.method(frame, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 1000, 876));
  t.mock.method(pane, 'getBoundingClientRect', () => new window.DOMRect(580, 68, 420, 478));
  t.mock.method(editor, 'getBoundingClientRect', () => new window.DOMRect(700, 550 - page.scrollTop, 65, 28));
  editor.focus();
  const stop = watchSheetOverlay(frame as unknown as HTMLElement, pane as unknown as HTMLElement, 'line', 'name');
  try {
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '354px');
    page.scrollTop = 72;
    page.dispatchEvent(new window.Event('scroll', { bubbles: false }));
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '426px');
    assert.equal(document.activeElement, editor);
    assert.ok(editor.getBoundingClientRect().top > window.innerHeight - parseFloat(pane.style.getPropertyValue('--helper-editor-bottom')));
  } finally {
    stop?.();
  }
  assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '');
});
