import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdSheetFocus } from './sheet-focus.ts';

class KeyEvent extends Event {
  readonly key: string;
  readonly shiftKey: boolean;

  constructor(type: string, options: KeyboardEventInit = {}) {
    super(type, options);
    this.key = options.key ?? '';
    this.shiftKey = options.shiftKey ?? false;
  }
}

function redrawFixture() {
  const body = { classList: { contains: () => false } };
  const doc = Object.assign(new EventTarget(), { body, activeElement: body });
  class Input extends EventTarget {
    isConnected = true;
    selectionStart = 1;
    selectionEnd = 3;
    matches() { return true; }
    focus() { doc.activeElement = this as unknown as typeof body; }
    setSelectionRange(start: number, end: number) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
  }
  const box = new Input();
  const root = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(doc, { defaultView: { HTMLInputElement: Input, KeyboardEvent: KeyEvent } }),
    contains: (element: unknown) => element === box,
  });
  box.focus();
  const focus = holdSheetFocus(root as unknown as HTMLElement, box as unknown as HTMLElement);
  const pressOnBody = (key: string, shiftKey = false) => {
    const event = new KeyEvent('keydown', { key, shiftKey, cancelable: true });
    // The document capture listener sees the body target while the grid has detached the editor.
    Object.defineProperty(event, 'target', { value: body });
    doc.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { box, body, doc, focus, pressOnBody };
}

test('one Enter on the body during an unfinished render reaches the restored editor', async () => {
  for (const shift of [false, true]) {
    const { box, body, doc, focus, pressOnBody } = redrawFixture();
    const received: boolean[] = [];
    box.addEventListener('keydown', (event) => {
      assert.equal(doc.activeElement, box);
      received.push((event as KeyEvent).shiftKey);
    });
    let finish!: () => void;
    const rendered = new Promise<void>((resolve) => { finish = resolve; }).then(() => {
      box.isConnected = true;
      focus.restore();
    });
    doc.activeElement = body;
    box.isConnected = false;
    box.selectionStart = box.selectionEnd = 0;
    assert.equal(pressOnBody('Enter', shift), true);
    assert.deepEqual(received, [], 'the key is held until the grid draws the input');

    finish();
    await rendered;
    assert.deepEqual(received, [shift], 'one replay keeps the Enter direction after focus returns');
    assert.deepEqual([box.selectionStart, box.selectionEnd], [1, 3]);
    assert.equal(pressOnBody('Enter'), false, 'the render no longer listens for keys');
  }
});

test('a pointer action during redraw cancels delivery to the old editor', () => {
  const { box, body, doc, focus, pressOnBody } = redrawFixture();
  let delivered = 0;
  box.addEventListener('keydown', () => delivered++);
  doc.activeElement = body;
  assert.equal(pressOnBody('Tab'), false);
  assert.equal(pressOnBody('Enter'), true);
  doc.dispatchEvent(new Event('pointerdown'));
  focus.restore();
  assert.equal(delivered, 0);
  assert.equal(doc.activeElement, body);
});
