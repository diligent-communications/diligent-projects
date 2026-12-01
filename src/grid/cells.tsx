/**
 * The shared cells for sheets on the grid: a flat in-cell input (no box until hover or focus) that follows the one
 * keyboard model in keys.ts, and the line a refused value shows under the item name.
 *
 * A cell keeps no value of its own. The area owns the text (its draft or pending-text rules stay as they are) and
 * hands the cell `text`, `onText`, `onCommit` and `onRevert`. The cell only decides when to save and where to go.
 */
import { createContext, useContext, useRef, type ReactNode } from 'react';
import { keyAction, type CellMove } from './keys.ts';

/** What SheetGrid gives the cells drawn inside it: moving to another cell, and Escape on a cell with nothing to put back. */
export type SheetKeys = {
  move(row: string, column: string, move: CellMove): boolean;
  idleEscape(row: string): void;
};

export const SheetKeysContext = createContext<SheetKeys | null>(null);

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
  state?: 'saved' | 'pending' | 'refused';
  inputMode?: 'text' | 'numeric' | 'decimal';
  onText: (text: string) => void;
  /** Save what was typed. Called on leaving the cell by a key, or by blur. */
  onCommit: (text: string) => void;
  onRevert: () => void;
}) {
  const keys = useContext(SheetKeysContext);
  // The text last handed to onCommit. A key saves and moves; the blur that follows must not save the same text again.
  const committed = useRef<string | null>(null);

  function commit(value: string) {
    if (committed.current === value) return;
    committed.current = value;
    onCommit(value);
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
        onChange={(event) => {
          committed.current = null;
          onText(event.target.value);
        }}
        onBlur={(event) => commit(event.target.value)}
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
          commit(event.currentTarget.value);
          const moved = keys?.move(row, column, action) ?? false;
          // Tab with nowhere to go in the sheet leaves it, as the browser does; every other key stays in the cell.
          if (moved || action !== 'next' && action !== 'prev') event.preventDefault();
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
