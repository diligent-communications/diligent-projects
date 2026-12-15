import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { watchSheetOverlay } from './sheet-overlay.ts';

async function checkIntermediateOverlay(t: TestContext, scrollFocusedEditor: boolean) {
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
  t.mock.method(pane, 'getBoundingClientRect', () => {
    const top = Math.max(68, Number.parseFloat(pane.style.getPropertyValue('--helper-editor-top')) || 0);
    const bottom = 900 - (Number.parseFloat(pane.style.getPropertyValue('--helper-editor-bottom')) || 24);
    return new window.DOMRect(580, top, 420, bottom - top);
  });
  t.mock.method(editor, 'getBoundingClientRect', () => new window.DOMRect(700, 622 - page.scrollTop, 65, 28));
  page.scrollTop = 72;
  editor.focus();
  const stop = watchSheetOverlay(frame as unknown as HTMLElement, pane as unknown as HTMLElement, 'line', 'name', scrollFocusedEditor);
  try {
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '354px');
    const scrollPage = (top: number) => {
      page.scrollTop = top;
      page.dispatchEvent(new window.Event('scroll', { bubbles: false }));
      assert.equal(document.activeElement, editor);
      assert.equal(page.scrollTop, top);
      assert.equal(document.querySelector('.tabulator-tableholder')!.scrollLeft, 0);
    };
    // Moving farther away from the panel should not make it follow the editor.
    scrollPage(42);
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '354px');
    assert.equal(pane.style.getPropertyValue('--helper-editor-top'), '');

    // A real intersection still needs clearance on either sheet.
    scrollPage(144);
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '426px');
    assert.ok(editor.getBoundingClientRect().top > pane.getBoundingClientRect().bottom);
  } finally {
    stop?.();
  }
  assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '');
}
test('Estimate protects an overlapping focused editor during scrolling', async (t) => checkIntermediateOverlay(t, true));
test('Draws scrolling leaves the intermediate helper in place', async (t) => checkIntermediateOverlay(t, false));
