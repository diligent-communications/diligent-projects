import { useEffect, useId, useRef, type ReactNode } from 'react';
import './form-dialog.css';

/** Native modal with the same shell and actions as Accept estimate. */
export function FormDialog({ title, children, actions, onClose, onSubmit, className, pending = false, open = true }: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  onSubmit: () => void;
  /** Extra class for one create's layout. The shell class stays. */
  className?: string;
  /** While a write is in flight, Escape and Enter must not dismiss or send it again. */
  pending?: boolean;
  open?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, [open]);
  return (
    <dialog ref={dialog} className={className ? `accept-dialog form-dialog no-print ${className}` : 'accept-dialog form-dialog no-print'}
      aria-labelledby={titleId} aria-busy={pending ? true : undefined}
      onCancel={(event) => { event.preventDefault(); if (!pending) onClose(); }}>
      <form method="dialog" onSubmit={(event) => { event.preventDefault(); if (!pending) onSubmit(); }}>
        <h2 id={titleId}>{title}</h2>
        {children}
        <div className="dialog-actions">{actions}</div>
      </form>
    </dialog>
  );
}
