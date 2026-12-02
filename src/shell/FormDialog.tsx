import { useEffect, useId, useRef, type ReactNode } from 'react';

/** Native modal with the same shell and actions as Accept estimate. */
export function FormDialog({ title, children, actions, onClose, onSubmit }: {
  title: string;
  children: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog ref={dialog} className="accept-dialog no-print" aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <form method="dialog" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
        <h2 id={titleId}>{title}</h2>
        {children}
        <div className="dialog-actions">{actions}</div>
      </form>
    </dialog>
  );
}
