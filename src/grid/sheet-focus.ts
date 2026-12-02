import { keyAction } from './keys.ts';

/** Keep the focused editor and its Enter while the grid moves its DOM nodes. */
export function holdSheetFocus(root: HTMLElement, box: HTMLElement) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const input = view && box instanceof view.HTMLInputElement ? box : null;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  let held = true;
  let enter: { shiftKey: boolean } | undefined;

  const isFocusGap = (target: Element | null) => !target || target === doc.body
    || (target.classList.contains('tabulator-cell') && target.contains(box));
  const onKeyDown = (event: KeyboardEvent) => {
    const target = doc.activeElement;
    if (!input?.matches('[data-cell-input]') || target === box || !isFocusGap(target) || event.target !== target
      || event.key !== 'Enter' || event.defaultPrevented || event.isComposing || event.repeat || !keyAction(event)) return;
    enter ??= { shiftKey: event.shiftKey };
    event.preventDefault();
    event.stopPropagation();
  };
  const onFocusIn = () => {
    if (doc.activeElement !== box && !isFocusGap(doc.activeElement)) cancel();
  };
  function cancel() {
    held = false;
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('pointerdown', cancel, true);
  }
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('pointerdown', cancel, true);

  return {
    get box() { return held ? box : null; },
    cancel,
    restore() {
      if (!held) return;
      cancel();
      if (!box.isConnected || !root.contains(box)) return;
      if (doc.activeElement !== box && isFocusGap(doc.activeElement)) {
        box.focus({ preventScroll: true });
        if (input && start != null && end != null) input.setSelectionRange(start, end);
      }
      if (enter && view && doc.activeElement === box) {
        box.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Enter', ...enter, bubbles: true, cancelable: true }));
      }
    },
  };
}
