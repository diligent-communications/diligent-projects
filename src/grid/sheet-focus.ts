import { heldEditorKey, isEditorMove, replayEditorKey, type EditorKey } from './editor-key.ts';

/** Keep the focused editor and its keys while the grid moves its DOM nodes. */
export function holdSheetFocus(root: HTMLElement, box: HTMLElement, onRemoved?: (box: HTMLElement) => void) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const input = view && box instanceof view.HTMLInputElement ? box : null;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  const direction = input?.selectionDirection;
  let held = true;
  let moveHeld = false;
  const keys: EditorKey[] = [];

  const isFocusGap = (target: Element | null) => !target || target === doc.body
    || (target.classList.contains('tabulator-cell') && target.contains(box));
  const onKeyDown = (event: KeyboardEvent) => {
    const target = doc.activeElement;
    if (moveHeld || !input?.matches('[data-cell-input]') || target === box || !isFocusGap(target) || event.target !== target) return;
    const key = heldEditorKey(event);
    if (!key) return;
    keys.push(key);
    // A commit can keep focus on this editor until its response arrives. Stop collecting keys for it at the move.
    moveHeld = isEditorMove(key.key);
    event.preventDefault();
    event.stopPropagation();
  };
  const onFocusIn = () => {
    if (doc.activeElement !== box && !isFocusGap(doc.activeElement)) cancel();
  };
  function cancel() {
    held = false;
    keys.length = 0;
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
      const replay = keys.splice(0);
      cancel();
      if (doc.querySelector('dialog[open]')) return;
      if (!box.isConnected || !root.contains(box)) {
        if (isFocusGap(doc.activeElement)) onRemoved?.(box);
        return;
      }
      if (doc.activeElement !== box && isFocusGap(doc.activeElement)) {
        box.focus({ preventScroll: true });
        if (input && start != null && end != null) input.setSelectionRange(start, end, direction ?? undefined);
      }
      if (view && input) {
        for (const key of replay) {
          if (doc.activeElement !== input || !root.contains(input)) break;
          replayEditorKey(input, view, key);
        }
      }
    },
  };
}
