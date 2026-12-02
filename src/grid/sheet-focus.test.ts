import assert from 'node:assert/strict';
import { test } from 'node:test';
import { holdSheetFocus } from './sheet-focus.ts';

class KeyEvent extends Event {
  constructor(type: string, options: KeyboardEventInit = {}) {
    const { bubbles, cancelable, composed, ...keyboard } = options;
    super(type, { bubbles, cancelable, composed });
    Object.assign(this, keyboard);
  }
  declare readonly key: string;
  declare readonly shiftKey: boolean;
}

function redrawFixture(value = '123', selection: readonly [number, number] = [1, 3]) {
  const body = { classList: { contains: () => false } };
  const doc = Object.assign(new EventTarget(), {
    body, activeElement: body, dialogOpen: false,
    querySelector() { return this.dialogOpen ? {} : null; },
  });
  class Input extends EventTarget {
    ownerDocument = doc;
    isConnected = true;
    value = value;
    selectionStart = selection[0];
    selectionEnd = selection[1];
    selectionDirection = 'none';
    matches() { return true; }
    focus() { doc.activeElement = this as unknown as typeof body; }
    setSelectionRange(start: number, end: number, direction = 'none') {
      this.selectionStart = start;
      this.selectionEnd = end;
      this.selectionDirection = direction;
    }
    setRangeText(text: string, start: number, end: number) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.setSelectionRange(start + text.length, start + text.length);
    }
  }
  const box = new Input();
  const root = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(doc, { defaultView: { HTMLInputElement: Input, KeyboardEvent: KeyEvent, InputEvent: Event } }),
    contains: (element: unknown) => element === box,
  });
  box.focus();
  const focus = holdSheetFocus(root as unknown as HTMLElement, box as unknown as HTMLElement);
  const pressOnBody = (key: string, shiftKey = false, options: KeyboardEventInit = {}) => {
    const event = new KeyEvent('keydown', { key, shiftKey, ...options, cancelable: true });
    // The document capture listener sees the body target while the grid has detached the editor.
    Object.defineProperty(event, 'target', { value: body });
    doc.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { box, body, doc, focus, pressOnBody };
}

test('typing 25 across a pending render commits the whole amount on one Enter', async () => {
  const { box, body, doc, focus, pressOnBody } = redrawFixture('2', [1, 1]);
  const commits: string[] = [];
  let draft = box.value;
  box.addEventListener('input', () => { draft = box.value; });
  box.addEventListener('keydown', (event) => {
    if ((event as KeyEvent).key === 'Enter') commits.push(draft);
  });
  let finish!: () => void;
  const rendered = new Promise<void>((resolve) => { finish = resolve; }).then(() => {
    box.isConnected = true;
    focus.restore();
  });
  doc.activeElement = body;
  box.isConnected = false;
  pressOnBody('5');
  pressOnBody('Enter');
  assert.deepEqual(commits, []);

  finish();
  await rendered;
  assert.deepEqual(commits, ['25']);
});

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
  assert.equal(pressOnBody('Escape'), false);
  assert.equal(pressOnBody('a', false, { ctrlKey: true }), false);
  assert.equal(pressOnBody('v', false, { metaKey: true }), false);
  assert.equal(pressOnBody('5'), true);
  assert.equal(pressOnBody('Enter'), true);
  doc.dispatchEvent(new Event('pointerdown'));
  focus.restore();
  assert.equal(delivered, 0);
  assert.equal(doc.activeElement, body);
});

test('caret and editing keys replay in order and a move cannot send later keys to another editor', () => {
  const { box, body, doc, focus, pressOnBody } = redrawFixture('123', [3, 3]);
  const other = new EventTarget();
  const received: string[] = [];
  box.addEventListener('keydown', (event) => {
    const { key } = event as KeyEvent;
    received.push(key);
    if (key === 'Enter') doc.activeElement = other as unknown as typeof body;
  });
  other.addEventListener('keydown', () => assert.fail('a buffered key reached the next editor'));
  doc.activeElement = body;
  for (const key of ['Home', 'Delete', 'End', 'Backspace', '5', 'Enter', '9']) {
    assert.equal(pressOnBody(key), true);
  }
  focus.restore();
  assert.equal(box.value, '25');
  assert.deepEqual(received, ['Home', 'Delete', 'End', 'Backspace', '5', 'Enter']);
  assert.equal(doc.activeElement, other);
});

test('focus elsewhere, a dialog, or a removed row drops the buffered keys', () => {
  for (const cancel of ['focus', 'dialog', 'removed']) {
    const { box, body, doc, focus, pressOnBody } = redrawFixture('2', [1, 1]);
    box.addEventListener('keydown', () => assert.fail(`key replayed after ${cancel}`));
    doc.activeElement = body;
    assert.equal(pressOnBody('5'), true);
    if (cancel === 'focus') {
      doc.activeElement = { classList: { contains: () => false } };
      doc.dispatchEvent(new Event('focusin'));
      doc.activeElement = body;
    } else if (cancel === 'dialog') doc.dialogOpen = true;
    else box.isConnected = false;
    focus.restore();
    assert.equal(box.value, '2');
    assert.equal(doc.activeElement, body);
  }
});
