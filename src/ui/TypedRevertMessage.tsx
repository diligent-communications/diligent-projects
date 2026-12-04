import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { CellMessage } from '../grid/cells';
import type { TypedRevertChoice, TypedRevertTarget } from '../offline/job-device-edits';

/** Set by the Job page on a paired desktop page only; elsewhere a Revert link is offered to the person alone. */
export const TypedRevertChoices = createContext<((choice: TypedRevertChoice) => () => void) | null>(null);

/**
 * The message and Revert link under a line for typed Quantity or Manual cost text that is not applied. While it is
 * mounted, the open desktop page offers the same Revert to an agent for this cell, text and applied value.
 */
export function TypedRevertMessage({ target, onRevert, children }: {
  target: TypedRevertTarget;
  /** Drops the cell's typed text; with `expected`, only while the cell still holds that text. */
  onRevert: (expected?: string) => void;
  children: ReactNode;
}) {
  const register = useContext(TypedRevertChoices);
  const shown = useRef({ text: target.text, onRevert });
  shown.current = { text: target.text, onRevert };
  const { field, lineId, text, applied, message } = target;
  useLayoutEffect(() => register?.({
    field, lineId, text, applied, message,
    revert: (expected) => {
      if (shown.current.text !== expected) return false;
      shown.current.onRevert(expected);
      return true;
    },
  }), [register, field, lineId, text, applied, message]);
  return <CellMessage onRevert={() => onRevert()}>{children}</CellMessage>;
}
