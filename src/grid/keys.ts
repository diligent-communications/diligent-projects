/**
 * One keyboard model for every sheet's cells you can change. Pure, so it is tested without a browser.
 *
 * - Enter: down to the same column's next cell you can change. Shift+Enter: up.
 * - Tab: right to the next cell you can change, skipping read-only cells; at the row's end, on to the next row's
 *   first. Shift+Tab: left, and back to the row before at the row's start.
 * - Up and Down arrows: up or down, as Shift+Enter and Enter.
 * - Escape: put the saved value back and stay (the cell does that; it is not a move).
 *
 * Every move saves first; the cell does that before it asks where to go.
 */

export type CellMove = 'down' | 'up' | 'next' | 'prev';

export type CellAt = { row: string; column: string };

/** What a key does in a cell you can change: a move, putting the saved value back, or nothing of ours. */
export function keyAction(event: { key: string; shiftKey: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }): CellMove | 'revert' | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  switch (event.key) {
    case 'Enter':
      return event.shiftKey ? 'up' : 'down';
    case 'Tab':
      return event.shiftKey ? 'prev' : 'next';
    case 'ArrowDown':
      return 'down';
    case 'ArrowUp':
      return 'up';
    case 'Escape':
      return 'revert';
    default:
      return null;
  }
}

/**
 * Where a move goes, in the sheet's row and column order. Null when there is no cell to go to (the first or last
 * one you can change), so focus stays where it is.
 */
export function moveTarget(
  rows: readonly string[],
  columns: readonly string[],
  canEdit: (row: string, column: string) => boolean,
  from: CellAt,
  move: CellMove,
): CellAt | null {
  const rowIndex = rows.indexOf(from.row);
  const columnIndex = columns.indexOf(from.column);
  if (rowIndex < 0 || columnIndex < 0) return null;
  if (move === 'down' || move === 'up') {
    const step = move === 'down' ? 1 : -1;
    for (let index = rowIndex + step; index >= 0 && index < rows.length; index += step) {
      if (canEdit(rows[index]!, from.column)) return { row: rows[index]!, column: from.column };
    }
    return null;
  }
  // Tab reads the sheet as one run of cells, row by row, left to right.
  const step = move === 'next' ? 1 : -1;
  const width = columns.length;
  for (let index = rowIndex * width + columnIndex + step; index >= 0 && index < rows.length * width; index += step) {
    const row = rows[Math.floor(index / width)]!;
    const column = columns[index % width]!;
    if (canEdit(row, column)) return { row, column };
  }
  return null;
}
