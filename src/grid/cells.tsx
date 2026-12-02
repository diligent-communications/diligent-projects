/**
 * The shared cells for sheets on the grid: a flat in-cell input (no box until hover or focus) that follows the one
 * keyboard model in keys.ts, and the line a refused value shows under the item name.
 *
 * A cell keeps no value of its own. The area owns the text (its draft or pending-text rules stay as they are) and
 * hands the cell `text`, `onText`, `onCommit` and `onRevert`. The cell only decides when to save and where to go.
 */
import { createContext, useContext, useRef, type ComponentProps, type FocusEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { usePendingSheetEdit } from '../shell/status.ts';
import { keyAction, type CellMove } from './keys.ts';

/**
 * What SheetGrid gives the cells drawn inside it: moving to another cell, Escape on a cell with nothing to put back,
 * and whether the sheet is redrawing (moving or remaking its rows) right now.
 */
export type SheetKeys = {
  statusKey?: string;
  move(row: string, column: string, move: CellMove): boolean;
  idleEscape(row: string): void;
  redrawing(): boolean;
};

/**
 * Whether a blur saves the box's text. Only the person leaving the cell saves. A redraw the app causes takes the box out
 * of the page for a moment and blurs it: that must never save half-typed text, which stays pending in the box while
 * focus and caret come back.
 */
export function blurSaves(box: { isConnected: boolean }, keys: Pick<SheetKeys, 'redrawing'> | null): boolean {
  if (!box.isConnected) return false;
  return !(keys?.redrawing() ?? false);
}

/** The box's handlers for blur: save the text once, and only when the person left the cell. */
export function cellBlurHandler(keys: Pick<SheetKeys, 'redrawing'> | null, commit: (value: string) => void) {
  return (event: { currentTarget: { value: string; isConnected: boolean } }) => {
    if (!blurSaves(event.currentTarget, keys)) return;
    commit(event.currentTarget.value);
  };
}

export const SheetKeysContext = createContext<SheetKeys | null>(null);
export const rowEndColumn = '\u0000row-end';

type CommitAnswer = void | boolean | Promise<boolean>;
type CellState = 'saved' | 'pending' | 'refused';

/** The screen classifies the value using its own parser and save state. */
export function cellHasPendingEdit(state: CellState): boolean {
  return state !== 'saved';
}

export function enterAfterCommit(answer: CommitAnswer, move: () => void) {
  if (answer instanceof Promise) {
    void answer.then((accepted) => { if (accepted) move(); });
  } else if (answer !== false) {
    move();
  }
}

/** Consume the key when a refusal or an asynchronous commit must prevent the browser moving first. */
export function moveAfterCommit(answer: CommitAnswer, move: () => boolean): boolean {
  if (answer instanceof Promise) {
    enterAfterCommit(answer, move);
    return true;
  }
  return answer === false || move();
}

/** A screen puts this button in its last visible cell and names that column on the row. */
export function RowEndButton({ row, ...button }: ComponentProps<'button'> & { row: string }) {
  const keys = useContext(SheetKeysContext);
  return <button {...button} type="button" data-sheet-row-end="" onKeyDown={(event) => {
    button.onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== 'Tab') return;
    const move = keyAction(event);
    if ((move === 'next' || move === 'prev') && keys?.move(row, rowEndColumn, move)) event.preventDefault();
  }} />;
}

export function selectOnEntry(box: Pick<HTMLInputElement, 'select'>, entering: boolean) {
  if (entering) box.select();
}

export function useCellSelection(preserveOnFocus?: () => boolean) {
  const pointerEntry = useRef(false);
  return {
    onFocus(event: FocusEvent<HTMLInputElement>) {
      selectOnEntry(event.currentTarget, !preserveOnFocus?.());
    },
    onPointerDown(event: PointerEvent<HTMLInputElement>) {
      pointerEntry.current = event.currentTarget !== event.currentTarget.ownerDocument.activeElement;
    },
    onClick(event: MouseEvent<HTMLInputElement>) {
      selectOnEntry(event.currentTarget, pointerEntry.current);
      pointerEntry.current = false;
    },
  };
}

export function CellInput({
  row,
  column,
  label,
  text,
  saved,
  state = 'saved',
  inputMode = 'text',
  onText,
  onCommit,
  onRevert,
}: {
  /** The row's key and the column's key, as SheetGrid knows them. */
  row: string;
  column: string;
  label: string;
  /** What the box shows now, and the value it would put back. */
  text: string;
  saved: string;
  /** Refused: the value was not taken. Pending: typed and not in the record yet. Either shows a corner mark. */
  state?: CellState;
  inputMode?: 'text' | 'numeric' | 'decimal';
  onText: (text: string) => void;
  /** Save what was typed. Called on leaving the cell by a key, or by blur. */
  onCommit: (text: string) => CommitAnswer;
  onRevert: () => void;
}) {
  const keys = useContext(SheetKeysContext);
  usePendingSheetEdit(keys?.statusKey, cellHasPendingEdit(state));
  // The text last handed to onCommit. A key saves and moves; the blur that follows must not save the same text again.
  const committed = useRef<{ value: string; answer: CommitAnswer } | null>(null);
  const selection = useCellSelection(keys?.redrawing);

  function commit(value: string) {
    if (committed.current?.value === value) return committed.current.answer;
    const answer = onCommit(value);
    committed.current = { value, answer };
    return answer;
  }

  return (
    <span className="cell-edit" data-cell-state={state}>
      <input
        data-cell-input=""
        aria-label={label}
        aria-invalid={state === 'refused' ? true : undefined}
        inputMode={inputMode}
        autoComplete="off"
        spellCheck={false}
        value={text}
        {...selection}
        onChange={(event) => {
          committed.current = null;
          onText(event.target.value);
        }}
        onBlur={cellBlurHandler(keys, commit)}
        onKeyDown={(event) => {
          const action = keyAction(event);
          if (action === null) return;
          if (action === 'revert') {
            event.preventDefault();
            if (text !== saved || state !== 'saved') {
              committed.current = null;
              onRevert();
            } else {
              keys?.idleEscape(row);
            }
            return;
          }
          const box = event.currentTarget;
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (state === 'refused' || event.repeat) return;
            const answer = commit(box.value);
            const submitted = committed.current;
            enterAfterCommit(answer, () => {
              if (committed.current === submitted && box.ownerDocument.activeElement === box) keys?.move(row, column, action);
            });
            return;
          }
          const answer = state === 'refused' ? false : commit(box.value);
          const submitted = committed.current;
          const handled = moveAfterCommit(answer, () => committed.current === submitted
            && box.ownerDocument.activeElement === box && (keys?.move(row, column, action) ?? false));
          // Tab with nowhere to go in the sheet leaves it, as the browser does; every other key stays in the cell.
          if (handled || action !== 'next' && action !== 'prev') event.preventDefault();
        }}
      />
    </span>
  );
}

/** A refused value's message and its Revert, on the second line under the item name in the wide first column. */
export function CellMessage({ children, onRevert }: { children: ReactNode; onRevert: () => void }) {
  return (
    <span className="cell-message" role="alert">
      <span className="cell-message-text">{children}</span>
      <button type="button" className="cell-message-revert" onClick={onRevert}>Revert</button>
    </span>
  );
}
