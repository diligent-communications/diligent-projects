import { flushSync } from 'react-dom';

export type EditorKey = Pick<KeyboardEvent, 'key' | 'code' | 'location' | 'shiftKey' | 'repeat'>;

const caretKeys = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);
const editKeys = new Set(['Backspace', 'Delete']);
export const isEditorMove = (key: string) => key === 'Enter' || key === 'ArrowUp' || key === 'ArrowDown';
const printable = (key: string) => [...key].length === 1;

/** Capture the keys the editor can use while it is displaced. Global shortcuts keep their normal targets. */
export function heldEditorKey(event: KeyboardEvent): EditorKey | null {
  const { key, code, location, shiftKey, repeat } = event;
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey
    || (key === 'Enter' && repeat)
    || !(printable(key) || caretKeys.has(key) || editKeys.has(key) || isEditorMove(key))) return null;
  return { key, code, location, shiftKey, repeat };
}

function characterEdge(value: string, offset: number, backwards: boolean): number {
  const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value);
  const character = characters.containing(backwards ? offset - 1 : offset);
  return character ? character.index + (backwards ? 0 : character.segment.length) : offset;
}

/** Dispatch the same key handler first. Untrusted key events do not perform the input's native edits. */
export function replayEditorKey(input: HTMLInputElement, view: Window & typeof globalThis, held: EditorKey) {
  if (!input.dispatchEvent(new view.KeyboardEvent('keydown', { ...held, bubbles: true, cancelable: true }))
    || input.ownerDocument.activeElement !== input) return;

  let start = input.selectionStart;
  let end = input.selectionEnd;
  if (start == null || end == null) return;
  const { key, shiftKey } = held;
  const value = input.value;
  if (caretKeys.has(key)) {
    const backwards = key === 'ArrowLeft' || key === 'Home';
    const direction = input.selectionDirection;
    const anchor = direction === 'backward' ? end : start;
    const active = direction === 'backward' ? start : end;
    const next = key === 'Home' ? 0 : key === 'End' ? value.length
      : !shiftKey && start !== end ? (backwards ? start : end)
        : characterEdge(value, active, backwards);
    if (shiftKey) input.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
    else input.setSelectionRange(next, next);
    return;
  }
  if (input.readOnly || input.disabled || !(printable(key) || editKeys.has(key))) return;
  const inserting = printable(key);
  const inputType = inserting ? 'insertText' : key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward';
  if (!inserting && start === end) {
    if (key === 'Backspace') start = characterEdge(value, start, true);
    else end = characterEdge(value, end, false);
    if (start === end) return;
  }
  const data = inserting ? key : null;
  if (!input.dispatchEvent(new view.InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true }))
    || input.ownerDocument.activeElement !== input) return;
  // setRangeText skips the native length check. Keep the same input and change handlers as live typing.
  if (data !== null && input.maxLength >= 0 && value.length - (end - start) + data.length > input.maxLength) return;
  // A following Enter must see the new draft in the screen as well as in the input.
  flushSync(() => {
    input.setRangeText(data ?? '', start, end, 'end');
    input.dispatchEvent(new view.InputEvent('input', { inputType, data, bubbles: true }));
  });
}
