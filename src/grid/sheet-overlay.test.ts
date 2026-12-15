import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Window } from 'happy-dom';
import { watchSheetOverlay } from './sheet-overlay.ts';

function intermediateOverlay(t: TestContext, initialEditorTop: number) {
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
  const holder = document.querySelector('.tabulator-tableholder')!;
  const editor = document.querySelector('input')!;
  t.mock.method(frame, 'getBoundingClientRect', () => new window.DOMRect(0, 0, 1000, 876));
  t.mock.method(pane, 'getBoundingClientRect', () => {
    const top = Math.max(68, Number.parseFloat(pane.style.getPropertyValue('--helper-editor-top')) || 0);
    const bottom = 900 - (Number.parseFloat(pane.style.getPropertyValue('--helper-editor-bottom')) || 24);
    return new window.DOMRect(580, top, 420, bottom - top);
  });
  t.mock.method(editor, 'getBoundingClientRect', () => new window.DOMRect(700, initialEditorTop - page.scrollTop, 65, 28));
  return { window, document, frame, pane, page, holder, editor };
}

test('Estimate protects an overlapping focused editor during scrolling', (t) => {
  const { window, frame, pane, page, editor } = intermediateOverlay(t, 622);
  page.scrollTop = 72;
  editor.focus();
  const stop = watchSheetOverlay(frame as unknown as HTMLElement, pane as unknown as HTMLElement, 'line', 'name', true);
  try {
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '354px');

    // As the editor moves farther away from the panel, the panel can stay put.
    page.scrollTop = 42;
    page.dispatchEvent(new window.Event('scroll'));
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '354px');

    page.scrollTop = 144;
    page.dispatchEvent(new window.Event('scroll'));
    assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '426px');
    assert.ok(editor.getBoundingClientRect().top > pane.getBoundingClientRect().bottom);
  } finally {
    stop?.();
  }
  assert.equal(pane.style.getPropertyValue('--helper-editor-bottom'), '');
  assert.equal(pane.style.getPropertyValue('--helper-editor-top'), '');
});

test('Draws keeps its Helper bounds when a focused amount crosses either edge', (t) => {
  const { window, document, frame, pane, page, holder, editor } = intermediateOverlay(t, 910);
  editor.value = '12.34';
  editor.focus();
  const stop = watchSheetOverlay(frame as unknown as HTMLElement, pane as unknown as HTMLElement, 'line', 'name');
  const paneEdges = () => {
    const { top, bottom } = pane.getBoundingClientRect();
    return [top, bottom];
  };
  const intersectsPane = () => {
    const { top, bottom } = editor.getBoundingClientRect();
    return top < 876 && bottom > 68;
  };
  try {
    assert.deepEqual(paneEdges(), [68, 876]);
    for (const [scrollTop, intersects] of [[15, false], [75, true], [875, false], [75, true], [0, false]] as const) {
      page.scrollTop = scrollTop;
      page.dispatchEvent(new window.Event('scroll'));
      assert.equal(intersectsPane(), intersects);
      assert.deepEqual(paneEdges(), [68, 876], 'the Draws Helper stays below the header and above the footer');
      assert.ok(document.activeElement === editor);
      assert.equal(editor.value, '12.34');
      assert.equal(page.scrollTop, scrollTop);
      assert.equal(holder.scrollLeft, 0);
    }
  } finally {
    stop?.();
  }
});
