/**
 * The helper pane: the shell's slot on the right that the open area fills for the line or task in hand.
 *
 * - On wide windows it is a column when the sheet still has 1,100 px. Otherwise it opens over the sheet from
 *   the right edge. On a phone it is a sheet from the foot of the screen.
 * - Escape, or its Close, closes it.
 * - An area draws one `<HelperPane open title onClose>` with its content. While `open` is false the slot is empty and
 *   hidden, and the sheet has the full width. Draws and Schedule fill it the same way in their slices.
 */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { watchSheetOverlay } from '../grid/sheet-overlay.ts';
import { Icon } from './icons.tsx';

export type HelperSlot = { node: HTMLElement | null; setOpen: (open: boolean) => void; visible: boolean };

export const HelperSlotContext = createContext<HelperSlot | null>(null);

export function HelperPane({ open, title, onClose, children, rowKey, firstFigure, keepFocusedEditorVisible = false }: {
  open: boolean;
  /** The pane's header line: what it is showing, such as the line's name. */
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  rowKey?: string;
  firstFigure?: string;
  keepFocusedEditorVisible?: boolean;
}) {
  const slot = useContext(HelperSlotContext);
  const setOpen = slot?.setOpen;
  useEffect(() => {
    setOpen?.(open);
  }, [open, setOpen]);
  useEffect(() => () => setOpen?.(false), [setOpen]);
  const node = slot?.node ?? null;
  const visible = slot?.visible ?? false;
  useEffect(() => {
    const frame = node?.closest<HTMLElement>('.app-shell');
    if (!frame || !node || !open || !visible || !rowKey || !firstFigure) return;
    if (typeof ResizeObserver !== 'undefined') return watchSheetOverlay(frame, node, rowKey, firstFigure, keepFocusedEditorVisible);
  }, [node, open, visible, rowKey, firstFigure, keepFocusedEditorVisible]);
  if (!open || !node) return null;
  return createPortal(<HelperContents title={title} onClose={onClose} visible={visible}>{children}</HelperContents>, node);
}

export function HelperContents({ title, onClose, children, visible }: { title: ReactNode; onClose: () => void; children?: ReactNode; visible: boolean }) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!visible) return undefined;
    // Escape anywhere closes it, unless something else used the key first (a cell putting its value back) or a
    // dialog over the page has it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('dialog')) return;
      event.preventDefault();
      closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [visible]);
  return (
    <>
      <header className="helper-head">
        <h2>{title}</h2>
        <button type="button" className="button button-plain helper-close" aria-label="Close" onClick={onClose}><Icon name="close" /></button>
      </header>
      {children == null ? null : <div className="helper-body">{children}</div>}
    </>
  );
}
